import { pgTable, uuid, varchar, text, integer, boolean, timestamp, index, uniqueIndex, foreignKey, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type {
  SoftwareRemovalRunStatus,
  SoftwareRemovalSkipReason,
  SoftwareRemovalTargetStatus,
} from '@breeze/shared';
import { organizations } from './orgs';
import { users } from './users';
import { softwarePolicies } from './softwarePolicies';

/**
 * Removal runs (#8959 W3a): one row per (organization, title, request). A
 * removal across organizations writes one run per organization. Shape 1
 * tenancy, forced RLS (migrations/2027-02-25-130000-software-removal-runs.sql).
 */
export const softwareRemovalRuns = pgTable('software_removal_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  softwareName: varchar('software_name', { length: 500 }).notNull(),
  vendor: varchar('vendor', { length: 200 }),
  keepRemoving: boolean('keep_removing').notNull().default(false),
  policyId: uuid('policy_id').references(() => softwarePolicies.id, { onDelete: 'set null' }),
  requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  stoppedByUserId: uuid('stopped_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  devicesTargeted: integer('devices_targeted').notNull().default(0),
  devicesSkipped: integer('devices_skipped').notNull().default(0),
  devicesRemoved: integer('devices_removed').notNull().default(0),
  devicesFailed: integer('devices_failed').notNull().default(0),
  devicesCancelled: integer('devices_cancelled').notNull().default(0),
  status: varchar('status', { length: 20 }).$type<SoftwareRemovalRunStatus>().notNull().default('running'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
}, (t) => ({
  idOrgUq: uniqueIndex('software_removal_runs_id_org_uq').on(t.id, t.orgId),
  orgTitleIdx: index('software_removal_runs_org_title_idx').on(
    t.orgId,
    sql`lower(${t.softwareName})`,
    sql`lower(coalesce(${t.vendor}, ''))`,
    sql`${t.createdAt} DESC`,
  ),
}));

/**
 * One row per device a run considered: queued, or skipped with its reason.
 * `targetDeviceUuid` is a snapshot with no FK, deliberately not named
 * `device_id`, so the device org-move trigger never rewrites it (the fleet
 * remediation precedent). The composite (run_id, org_id) FK pins a target to
 * its run's organization and is DEFERRABLE INITIALLY IMMEDIATE (org merge).
 */
export const softwareRemovalRunTargets = pgTable('software_removal_run_targets', {
  runId: uuid('run_id').notNull(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  targetDeviceUuid: uuid('target_device_uuid').notNull(),
  hostnameSnapshot: varchar('hostname_snapshot', { length: 255 }),
  siteIdSnapshot: uuid('site_id_snapshot'),
  versions: text('versions').array().notNull().default(sql`'{}'::text[]`),
  status: varchar('status', { length: 20 }).$type<SoftwareRemovalTargetStatus>().notNull(),
  skipReason: varchar('skip_reason', { length: 80 }).$type<SoftwareRemovalSkipReason>(),
  deviceCommandId: uuid('device_command_id'),
  // The agent's reason, redacted. Excluded from tenant export (sensitive), as
  // the fleet remediation targets' result_summary is.
  resultSummary: text('result_summary'),
  queuedAt: timestamp('queued_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.runId, t.targetDeviceUuid] }),
  runOrgFk: foreignKey({
    columns: [t.runId, t.orgId],
    foreignColumns: [softwareRemovalRuns.id, softwareRemovalRuns.orgId],
    name: 'software_removal_run_targets_run_org_fk',
  }).onDelete('cascade'),
  orgIdx: index('software_removal_run_targets_org_idx').on(t.orgId),
  deviceStatusIdx: index('software_removal_run_targets_device_status_idx').on(t.targetDeviceUuid, t.status),
}));

export type SoftwareRemovalRun = typeof softwareRemovalRuns.$inferSelect;
export type SoftwareRemovalRunTarget = typeof softwareRemovalRunTargets.$inferSelect;
