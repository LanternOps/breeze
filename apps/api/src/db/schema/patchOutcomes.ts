import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  BrokenInstallRestoreResult,
  BrokenInstallStatus,
  OutcomeFailureClass,
  PatchOutcome,
  PatchOutcomeKind,
  PatchProvider,
} from '@breeze/shared';
import { organizations } from './orgs';
import { devices } from './devices';
import { alerts } from './alerts';
import { users } from './users';

/**
 * Third-party patch outcomes (#14129, wave W2a; plan contract C5, spec §7.1 and §7.4).
 * Migration: 2027-02-22-100300-patch-install-outcomes.sql, which also owns what Drizzle does not
 * express here: DEFERRABLE INITIALLY IMMEDIATE on both composite FKs, the pattern CHECKs on package
 * ids, versions and winget codes, the length CHECK on the device facts, the RLS policies, and the
 * device org-move trigger breeze_patch_broken_installs_device_moved.
 *
 * Tenancy shape 1 on both tables (direct org_id, the device's org). `source` is the provider
 * (`winget`), derived by `patchProviderKey` (services/patchOutcomes/providerKey.ts), never
 * `patches.source`. No json; reported package ids, versions and winget codes are pattern-checked,
 * and the device facts (agent version, OS build, arch) are copied from the devices row.
 */

/**
 * Append-only: one row per device × package × attempt. History that stays with the source org on
 * a device move (excluded from breeze_device_child_orgid_tables(), like fix_outcomes), so it has no
 * FK to devices; the device cascade list deletes it with the device.
 */
export const patchInstallOutcomes = pgTable('patch_install_outcomes', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull(),
  kind: text('kind').$type<PatchOutcomeKind>().notNull(),
  /** The install this row describes. */
  commandId: uuid('command_id').notNull(),
  /** The command whose result carried the row; differs from `commandId` only for an install settled by `verify_packages`. */
  reportedByCommandId: uuid('reported_by_command_id').notNull(),
  patchJobId: uuid('patch_job_id'),
  patchId: uuid('patch_id'),
  source: text('source').$type<PatchProvider>().notNull(),
  packageId: text('package_id').notNull(),
  fromVersion: text('from_version'),
  expectedVersion: text('expected_version'),
  actedVersion: text('acted_version'),
  toVersion: text('to_version'),
  outcome: text('outcome').$type<PatchOutcome>().notNull(),
  /** The result named a package the server's command named. Only bound rows count. */
  bound: boolean('bound').notNull(),
  failureClass: text('failure_class').$type<OutcomeFailureClass>(),
  wingetCode: text('winget_code'),
  installerExitCode: integer('installer_exit_code'),
  timedOut: boolean('timed_out').notNull().default(false),
  interrupted: boolean('interrupted').notNull().default(false),
  /** The entry's `rebootRequired`. */
  rebootPending: boolean('reboot_pending').notNull().default(false),
  agentVersion: text('agent_version'),
  osBuild: text('os_build'),
  arch: text('arch'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('patch_install_outcomes_id_org_uq').on(table.id, table.orgId),
  unique('patch_install_outcomes_report_uq').on(table.reportedByCommandId, table.source, table.packageId, table.kind),
  index('patch_install_outcomes_org_package_idx')
    .on(table.orgId, table.source, table.packageId, table.actedVersion, table.createdAt),
  index('patch_install_outcomes_device_package_idx')
    .on(table.deviceId, table.source, table.packageId, table.createdAt.desc()),
  // The advisory aggregator's window scan (2027-02-24-100300-patch-advisories.sql).
  index('patch_install_outcomes_bound_install_created_idx')
    .on(table.createdAt)
    .where(sql`kind = 'install' AND bound`),
  check('patch_install_outcomes_kind_chk', sql`kind IN ('install', 'restore', 'repair', 'verify')`),
  check('patch_install_outcomes_outcome_chk', sql`outcome IN ('updated', 'unchanged', 'missing', 'other', 'unverified')`),
  check('patch_install_outcomes_source_chk', sql`source IN ('winget')`),
  check('patch_install_outcomes_failure_class_chk', sql`failure_class IS NULL OR failure_class IN (
    'installer_failed', 'hash_mismatch', 'download_failed', 'no_applicable_installer', 'disk_full',
    'network', 'app_in_use', 'pending_reboot', 'blocked_by_policy', 'timed_out', 'unknown')`),
]);

/**
 * Current state: at most one `open` record per device and package. Deleted on a device org move
 * (its `(opened_outcome_id, org_id)` key names a source-org outcome, so a restamp is unrepresentable).
 */
export const deviceBrokenInstalls = pgTable('device_broken_installs', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull(),
  source: text('source').$type<PatchProvider>().notNull(),
  packageId: text('package_id').notNull(),
  status: text('status').$type<BrokenInstallStatus>().notNull().default('open'),
  fromVersion: text('from_version'),
  failedVersion: text('failed_version'),
  /**
   * The app's name as known when the record opened (#14618), for the banner; null when nothing named
   * it. Kept because its sources are gone or pruned while the record is still open
   * (`services/patchOutcomes/brokenInstallName.ts`).
   */
  displayName: text('display_name'),
  openedOutcomeId: uuid('opened_outcome_id').notNull(),
  restoreResult: text('restore_result').$type<BrokenInstallRestoreResult>(),
  alertId: uuid('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
  /** A maintenance window suppressing alerts defers the alert to this time. */
  alertDeferredUntil: timestamp('alert_deferred_until', { withTimezone: true }),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  nextVerifyAt: timestamp('next_verify_at', { withTimezone: true }),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  closedBy: uuid('closed_by').references(() => users.id, { onDelete: 'set null' }),
}, (table) => [
  foreignKey({
    name: 'device_broken_installs_outcome_org_fk',
    columns: [table.openedOutcomeId, table.orgId],
    foreignColumns: [patchInstallOutcomes.id, patchInstallOutcomes.orgId],
  }),
  foreignKey({
    name: 'device_broken_installs_device_org_fk',
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
  }).onDelete('cascade'),
  // winget ids are case-insensitive, so the open-record key is too.
  uniqueIndex('device_broken_installs_open_uq')
    .on(table.deviceId, table.source, sql`lower(${table.packageId})`)
    .where(sql`status = 'open'`),
  index('device_broken_installs_org_status_idx').on(table.orgId, table.status),
  index('device_broken_installs_device_idx').on(table.deviceId),
  index('device_broken_installs_opened_outcome_idx').on(table.openedOutcomeId),
  index('device_broken_installs_alert_idx').on(table.alertId).where(sql`alert_id IS NOT NULL`),
  index('device_broken_installs_closed_by_idx').on(table.closedBy).where(sql`closed_by IS NOT NULL`),
  check('device_broken_installs_status_chk', sql`status IN ('open', 'restored', 'recovered', 'dismissed')`),
  check(
    'device_broken_installs_restore_result_chk',
    sql`restore_result IS NULL OR restore_result IN ('restored', 'failed', 'not_attempted')`,
  ),
  check('device_broken_installs_source_chk', sql`source IN ('winget')`),
  check('device_broken_installs_closed_shape_chk', sql`(status = 'open') = (closed_at IS NULL)`),
]);
