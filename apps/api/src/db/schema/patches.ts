import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  boolean,
  jsonb,
  pgEnum,
  integer,
  date,
  bigint,
  foreignKey,
  uniqueIndex,
  index,
  check
} from 'drizzle-orm/pg-core';
import type { HoldReasonCode, PatchIneligibleReason, PatchProvider } from '@breeze/shared';
import { sql } from 'drizzle-orm';
import { organizations } from './orgs';
import { partners } from './orgs';
import { devices } from './devices';
import { users } from './users';
import { scripts } from './scripts';

export const patchSourceEnum = pgEnum('patch_source', [
  'microsoft',
  'apple',
  'linux',
  'third_party',
  'custom'
]);

export const patchSeverityEnum = pgEnum('patch_severity', [
  'critical',
  'important',
  'moderate',
  'low',
  'unknown'
]);

export const patchApprovalStatusEnum = pgEnum('patch_approval_status', [
  'pending',
  'approved',
  'rejected',
  'deferred'
]);

export const devicePatchStatusEnum = pgEnum('device_patch_status', [
  'pending',
  'installed',
  'failed',
  'skipped',
  'missing'
]);

/**
 * device_patches.status values that mean "the device still needs this patch
 * installed" — the set that counts toward outstanding / "missing patch" metrics
 * and that patch automation is allowed to act on.
 *
 * IMPORTANT: 'missing' is deliberately NOT in this set. Despite its name,
 * 'missing' is a TOMBSTONE, not "a patch the device is missing". Agent scan
 * ingestion (routes/agents/patches.ts) marks ALL of a device's existing rows
 * 'missing' at the start of every scan, then re-inserts the rows the current
 * scan actually reports as 'pending' / 'installed'. Rows left at 'missing' are
 * stale records from a prior scan that the latest scan no longer reports (e.g.
 * a package upgraded to a new externalId) — they never get cleaned up and grow
 * unbounded. Counting them as outstanding made a fully-patched Linux box report
 * ~960 "missing" patches in the compliance view. Only 'pending' is outstanding.
 */
export const OUTSTANDING_DEVICE_PATCH_STATUSES = ['pending'] as const;

export const patchJobStatusEnum = pgEnum('patch_job_status', [
  'scheduled',
  'running',
  'completed',
  'failed',
  'cancelled'
]);

export const patchJobResultStatusEnum = pgEnum('patch_job_result_status', [
  'pending',
  'running',
  // #5128 W3: the install_patches command is persisted with a deliver_by and is
  // waiting for the device's next heartbeat. Non-terminal, like pending/running,
  // but owned by the DELIVERY clock (the device_commands reaper), not by
  // reapStalePatchJobResults' execution clock.
  'queued',
  'completed',
  'failed',
  'skipped'
]);

export const patchRollbackStatusEnum = pgEnum('patch_rollback_status', [
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled'
]);

export const patchComplianceReportStatusEnum = pgEnum('patch_compliance_report_status', [
  'pending',
  'running',
  'completed',
  'failed',
  // The report file was removed by the retention job (jobs/patchReportRetention.ts).
  'expired'
]);

export const patchComplianceReportFormatEnum = pgEnum('patch_compliance_report_format', [
  'csv',
  'pdf'
]);

export const patchPolicyKindEnum = pgEnum('patch_policy_kind', [
  'ring',
  'legacy',
]);

export const patches = pgTable('patches', {
  id: uuid('id').primaryKey().defaultRandom(),
  source: patchSourceEnum('source').notNull(),
  externalId: varchar('external_id', { length: 255 }).notNull(),
  vendor: varchar('vendor', { length: 255 }),
  packageId: varchar('package_id', { length: 256 }),
  version: varchar('version', { length: 64 }),
  title: varchar('title', { length: 500 }).notNull(),
  description: text('description'),
  severity: patchSeverityEnum('severity'),
  category: varchar('category', { length: 100 }),
  osTypes: text('os_types').array(),
  osVersions: text('os_versions').array(),
  architecture: text('architecture').array(),
  releaseDate: date('release_date'),
  kbArticleUrl: text('kb_article_url'),
  supersedes: text('supersedes').array(),
  supersededBy: text('superseded_by'),
  requiresReboot: boolean('requires_reboot').notNull().default(false),
  downloadUrl: text('download_url'),
  downloadSizeMb: integer('download_size_mb'),
  installCommand: text('install_command'),
  uninstallCommand: text('uninstall_command'),
  detectScript: text('detect_script'),
  metadata: jsonb('metadata'),
  cveIds: text('cve_ids').array(),
  // The curated third-party catalog entry this row's key names, set from the
  // key alone (routes/agents/patches.ts, the 2027-02-14-140000 migration).
  // Only for such a row are the shared title and vendor authoritative; for any
  // other row each device's own report wins (services/patchReportedAttributes.ts).
  // FK patches_curated_catalog_id_fk (ON DELETE SET NULL) lives in the migration:
  // thirdPartyCatalog.ts imports this file.
  curatedCatalogId: uuid('curated_catalog_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  sourceExternalIdUnique: uniqueIndex('patches_source_external_id_unique').on(table.source, table.externalId)
}));

export const patchPolicies = pgTable('patch_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id),
  kind: patchPolicyKindEnum('kind').notNull().default('ring'),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  enabled: boolean('enabled').notNull().default(true),
  targets: jsonb('targets').notNull().default({}),
  autoApprove: jsonb('auto_approve').notNull().default({}),
  schedule: jsonb('schedule').notNull().default({}),
  rebootPolicy: jsonb('reboot_policy').notNull().default({}),
  rollbackOnFailure: boolean('rollback_on_failure').notNull().default(false),
  preInstallScript: uuid('pre_install_script_id').references(() => scripts.id),
  postInstallScript: uuid('post_install_script_id').references(() => scripts.id),
  notifyOnComplete: boolean('notify_on_complete').notNull().default(false),
  // Update Ring fields
  ringOrder: integer('ring_order').notNull().default(0),
  deferralDays: integer('deferral_days').notNull().default(0),
  deadlineDays: integer('deadline_days'),
  gracePeriodHours: integer('grace_period_hours').notNull().default(4),
  categories: text('categories').array().notNull().default([]),
  excludeCategories: text('exclude_categories').array().notNull().default([]),
  categoryRules: jsonb('category_rules').notNull().default([]),
  // Per-app block/pin rules (#8184), validated by ringAppRulesSchema.
  // CHECK patch_policies_app_rules_array_chk (array) lives in the migration.
  appRules: jsonb('app_rules').notNull().default([]),
  // Windows feature-release policy (block | allow | pin), validated by
  // ringFeatureUpdatesSchema. CHECK patch_policies_feature_updates_object_chk
  // (object) lives in the migration. Default block = pre-control behaviour.
  featureUpdates: jsonb('feature_updates').notNull().default({ mode: 'block' }),
  // Third-party patch outcomes (#14129, spec §8.5). Both default on, also for rings created before
  // the columns: follow automatic holds (and, later, advisories); put the previous version back
  // when an update removed the app. `rollbackOnFailure` above is unrelated and unused.
  holdFailingVersions: boolean('hold_failing_versions').notNull().default(true),
  restorePreviousOnMissing: boolean('restore_previous_on_missing').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});

export const patchApprovals = pgTable('patch_approvals', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id),
  patchId: uuid('patch_id').notNull().references(() => patches.id),
  policyId: uuid('policy_id').references(() => patchPolicies.id),
  ringId: uuid('ring_id').references(() => patchPolicies.id),
  status: patchApprovalStatusEnum('status').notNull().default('pending'),
  approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: timestamp('approved_at'),
  deferUntil: timestamp('defer_until'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  // Partner-scoped: one approval per (partner, patch, ring). NULL ring = partner-wide blanket.
  partnerPatchRingUnique: uniqueIndex('patch_approvals_partner_patch_ring_unique').on(
    table.partnerId,
    table.patchId,
    sql`COALESCE(${table.ringId}, '00000000-0000-0000-0000-000000000000')`
  )
}));

/**
 * "Do not install version V of package P" for every org under a partner (#14129, wave W3a; plan
 * contract C7, spec §8.1-8.2). Migration: 2027-02-23-100300-patch-version-holds.sql, which also owns
 * the pattern CHECKs on package ids and versions, the RLS policies (partner axis plus the SELECT-only
 * own-partner branch) and `breeze_patch_held_versions()`, the only reader enforcement uses
 * (services/patchHolds/resolver.ts).
 *
 * `source` is the provider (`winget`), never `patches.source`. Identity is case-insensitive:
 * uniqueness is on lower(package_id), lower(version), so an upsert targets
 * ON CONFLICT (partner_id, source, lower(package_id), lower(version)).
 */
export const patchVersionHolds = pgTable('patch_version_holds', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id, { onDelete: 'cascade' }),
  source: text('source').$type<PatchProvider>().notNull(),
  packageId: text('package_id').notNull(),
  version: text('version').notNull(),
  state: text('state').$type<'held' | 'released'>().notNull().default('held'),
  origin: text('origin').$type<'auto' | 'manual'>().notNull(),
  reasonCode: text('reason_code').$type<HoldReasonCode>().notNull(),
  /** NULL = every org under the partner; set = only this org, whose devices alone evidenced the (automatic) hold. */
  limitedToOrgId: uuid('limited_to_org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  /** Distinct devices across the whole partner; shown only to callers with partner-wide access. */
  damagedDevices: integer('damaged_devices').notNull().default(0),
  failedDevices: integer('failed_devices').notNull().default(0),
  /** A technician's words on a manual hold (<= 200 chars), never device text. */
  note: text('note'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  releasedBy: uuid('released_by').references(() => users.id, { onDelete: 'set null' }),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  /** NULL = until released. */
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  uniqueIndex('patch_version_holds_key_uidx').on(
    table.partnerId,
    table.source,
    sql`lower(${table.packageId})`,
    sql`lower(${table.version})`
  ),
  check('patch_version_holds_state_chk', sql`state IN ('held', 'released')`),
  check('patch_version_holds_origin_chk', sql`origin IN ('auto', 'manual')`),
  check('patch_version_holds_reason_code_chk', sql`reason_code IN ('removes_app', 'fails_to_install', 'manual')`),
  check('patch_version_holds_source_chk', sql`source IN ('winget')`),
  check('patch_version_holds_limited_org_chk', sql`limited_to_org_id IS NULL OR (state = 'held' AND origin = 'auto')`),
  index('patch_version_holds_limited_org_idx').on(table.limitedToOrgId).where(sql`limited_to_org_id IS NOT NULL`)
]);

export const devicePatches = pgTable('device_patches', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  patchId: uuid('patch_id').notNull().references(() => patches.id),
  status: devicePatchStatusEnum('status').notNull().default('pending'),
  installedAt: timestamp('installed_at'),
  installedVersion: varchar('installed_version', { length: 100 }),
  // Agent-observed available upgrade version, scoped to this device and tenant.
  availableVersion: varchar('available_version', { length: 64 }),
  lastCheckedAt: timestamp('last_checked_at'),
  failureCount: integer('failure_count').notNull().default(0),
  lastError: text('last_error'),
  rollbackAvailable: boolean('rollback_available').notNull().default(false),
  // Windows install scope the patch was discovered at: 'machine' | 'user'
  // (#2727). NULL for providers with no scope concept and for rows written
  // before the user-context winget pass existed; NULL is treated as
  // machine-wide. Constrained by device_patches_scope_chk.
  scope: varchar('scope', { length: 16 }),
  // This device's own agent-reported severity/category, written unconditionally
  // by every scan (routes/agents/patches.ts) regardless of trust — unlike
  // patches.severity/.category, which only a trusted source (a curated
  // third-party catalog match) may set. Scoped to this device_id/org_id row,
  // so one tenant's report can never move another tenant's classification.
  // Effective severity/category for approval rules, UI and reports is
  // COALESCE(patches.severity/.category, this row's reported_* value) — see
  // services/patchSeverityOverlay.ts.
  reportedSeverity: patchSeverityEnum('reported_severity'),
  // Where reported_severity came from, as the agent reported it (#9387):
  // 'vendor' (the vendor's own rating, e.g. Windows Update's MSRC severity) or
  // 'derived' (inferred agent-side from the update's classification/title
  // because the vendor published none). NULL when the agent sent no
  // provenance (older agents, non-Windows providers) or the severity is
  // unknown. Always written together with reported_severity so the pair can
  // never disagree. Constrained by device_patches_reported_severity_source_chk.
  reportedSeveritySource: varchar('reported_severity_source', { length: 16 }),
  reportedCategory: text('reported_category'),
  // What this device says the update is (#11073): driver, firmware, quality,
  // feature, definition or other. Per device on purpose: it decides what Breeze
  // patch jobs leave to a vendor lane, so it can never live on the shared row.
  // NULL (older agents, other providers) is never left to a lane. Constrained by
  // device_patches_reported_update_type_chk.
  reportedUpdateType: varchar('reported_update_type', { length: 16 }),
  // The vendor lane whose own update this is (#11073): dell, surface, hp or lenovo.
  // A lane only delivers its vendor's updates, so NULL (an Intel driver on a Surface,
  // say) is never left to one. Constrained by device_patches_reported_update_owner_chk.
  reportedUpdateOwner: varchar('reported_update_owner', { length: 16 }),
  // This device's own report of whether the update needs a restart, and of the
  // update's description. Per device on purpose: the shared `patches` row is
  // read by every tenant, so one device's report must not change what another
  // tenant sees or what another tenant's patch job does. NULL = this device has
  // not reported a value (older agents, or a row not re-reported since the
  // column was added); readers then fall back to the shared value. See
  // services/patchReportedAttributes.ts.
  reportedRequiresReboot: boolean('reported_requires_reboot'),
  reportedDescription: text('reported_description'),
  // This device's own report of what the update is: its title, vendor,
  // package id (the selector a per-device install sends back to this device
  // only) and release date (the anchor of this device's deferral window).
  // Same rule as above: never written to the shared row; NULL = not reported.
  reportedTitle: varchar('reported_title', { length: 500 }),
  reportedVendor: varchar('reported_vendor', { length: 255 }),
  reportedPackageId: varchar('reported_package_id', { length: 256 }),
  reportedReleaseDate: date('reported_release_date'),
  // Since when the update has been outstanding on this device (#15191). NULL while
  // it is installed. Kept while the row is 'missing', because every scan marks the
  // pending rows missing before it writes the reported ones back. Equal to
  // `created_at` when the row has been pending since it was created; later when the
  // clock restarted. See `upsertPendingPatches` and `upsertInstalledPatches`.
  pendingSince: timestamp('pending_since'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  devicePatchUnique: uniqueIndex('device_patches_device_patch_unique').on(table.deviceId, table.patchId),
  userScopeIdx: index('idx_device_patches_user_scope').on(table.deviceId).where(sql`scope = 'user'`),
  // Backs the `patches.pending` device-filter field (#968).
  pendingIdx: index('idx_device_patches_pending').on(table.deviceId).where(sql`status = 'pending'`),
  orgInstalledAtIdx: index('device_patches_org_installed_at_idx')
    .on(table.orgId, table.installedAt)
    .where(sql`${table.status} = 'installed'`),
  // The newest category reported for a patch (GET /patches,
  // catalogEffectivePatchCategorySql).
  reportedCategoryLatestIdx: index('idx_device_patches_reported_category_latest')
    .on(table.patchId, table.lastCheckedAt.desc().nullsLast(), table.id.desc())
    .where(sql`reported_category IS NOT NULL`)
}));

/** Pending patches of one device that no job may install now, by the evaluator's reason. */
export type PatchComplianceExceptions = Record<'os' | 'third_party', Partial<Record<PatchIneligibleReason, number>>>;

/**
 * One row per device: its pending patches judged against its update ring's rules and
 * deadline (#15191). Device state, so `org_id` is the device's org, restamped by the
 * composite FK's ON UPDATE CASCADE, which also marks the row (a trigger on this table).
 *
 * Dates and counts, not a state: "overdue" and "no recent data" follow from the dates
 * and the current time. Written through services/patchCompliance/store.ts only.
 */
export const devicePatchCompliance = pgTable('device_patch_compliance', {
  deviceId: uuid('device_id').primaryKey(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  // Bare uuid: a derived pointer, recomputed on every evaluation. NULL = no usable ring.
  ringId: uuid('ring_id'),
  osScannedAt: timestamp('os_scanned_at', { withTimezone: true }),
  thirdPartyScannedAt: timestamp('third_party_scanned_at', { withTimezone: true }),
  osCovered: boolean('os_covered').notNull().default(false),
  thirdPartyCovered: boolean('third_party_covered').notNull().default(false),
  osExpected: integer('os_expected').notNull().default(0),
  thirdPartyExpected: integer('third_party_expected').notNull().default(0),
  osDueAt: timestamp('os_due_at', { withTimezone: true }),
  thirdPartyDueAt: timestamp('third_party_due_at', { withTimezone: true }),
  osAwaiting: integer('os_awaiting').notNull().default(0),
  thirdPartyAwaiting: integer('third_party_awaiting').notNull().default(0),
  exceptions: jsonb('exceptions').$type<PatchComplianceExceptions>().notNull().default({ os: {}, third_party: {} }),
  // NULL until the device is judged for the first time.
  evaluatedAt: timestamp('evaluated_at', { withTimezone: true }),
  nextEvaluationAt: timestamp('next_evaluation_at', { withTimezone: true }),
  // A change waits to be judged since then; in the future while a worker has the row,
  // and after a failure.
  dirtyAt: timestamp('dirty_at', { withTimezone: true }),
  dirtySeq: bigint('dirty_seq', { mode: 'number' }).notNull().default(0),
}, (table) => [
  foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'device_patch_compliance_device_org_fk',
  }).onUpdate('cascade').onDelete('cascade'),
  index('device_patch_compliance_org_idx').on(table.orgId),
  index('device_patch_compliance_ring_idx').on(table.ringId).where(sql`${table.ringId} IS NOT NULL`),
  index('device_patch_compliance_dirty_idx').on(table.dirtyAt).where(sql`${table.dirtyAt} IS NOT NULL`),
  index('device_patch_compliance_next_idx').on(table.nextEvaluationAt).where(sql`${table.dirtyAt} IS NULL`),
  check(
    'device_patch_compliance_due_chk',
    sql`(${table.osDueAt} IS NULL) = (${table.osExpected} = 0) AND (${table.thirdPartyDueAt} IS NULL) = (${table.thirdPartyExpected} = 0)`,
  ),
]);

export const patchJobs = pgTable('patch_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  policyId: uuid('policy_id').references(() => patchPolicies.id),
  ringId: uuid('ring_id').references(() => patchPolicies.id),
  configPolicyId: uuid('config_policy_id'),
  name: varchar('name', { length: 255 }).notNull(),
  patches: jsonb('patches').notNull().default({}),
  targets: jsonb('targets').notNull().default({}),
  status: patchJobStatusEnum('status').notNull().default('scheduled'),
  scheduledAt: timestamp('scheduled_at'),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  devicesTotal: integer('devices_total').notNull().default(0),
  devicesCompleted: integer('devices_completed').notNull().default(0),
  devicesFailed: integer('devices_failed').notNull().default(0),
  devicesPending: integer('devices_pending').notNull().default(0),
  // #5128 W3: devices that have their install_patches command, at work on it or
  // still to receive it. The job stays non-terminal while this is > 0 (OD-9) — the
  // completion checker only terminalises when devicesPending AND devicesQueued
  // are both zero, so unfinished patching is never reported as completed.
  devicesQueued: integer('devices_queued').notNull().default(0),
  // When the scheduler last looked after the devices that wait for their turn
  // (jobs/patchRunTurns.ts). NULL: started by a version that had no turns.
  turnsCheckedAt: timestamp('turns_checked_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull()
});

export const patchJobResults = pgTable('patch_job_results', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => patchJobs.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  // NULL = a WHOLE-DEVICE summary row (the device was skipped, never
  // dispatched, or closed with no approved set), which is about the device's
  // outcome for the job rather than about any one patch. Nullable since
  // 2026-10-13-100200: the previous nil-UUID sentinel had no `patches` row and
  // raised 23503 on every real database.
  patchId: uuid('patch_id').references(() => patches.id),
  status: patchJobResultStatusEnum('status').notNull().default('pending'),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  exitCode: integer('exit_code'),
  output: text('output'),
  errorMessage: text('error_message'),
  rebootRequired: boolean('reboot_required').notNull().default(false),
  rebootedAt: timestamp('rebooted_at'),
  // #13202: why the job's restart of this device was held, on the summary row
  // only (`bitlocker_agent_too_old`, `bitlocker_suspend_failed`). Set once,
  // when NULL, by services/patchRestartHold.ts.
  restartHoldReason: varchar('restart_hold_reason', { length: 48 }),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (table) => ({
  // Used by patchRebootHandler and the patch-reboot policy machinery.
  // NOTE: originally backed the `system.rebootRequired` device filter (#968),
  // which was re-pointed to devices.pending_reboot in 2026-06-11-j.
  rebootPendingIdx: index('idx_patch_job_results_reboot_pending')
    .on(table.deviceId)
    .where(sql`reboot_required = true AND rebooted_at IS NULL`),
  // AI patch agent W03 (#5749): the failedWork / queued-offline evidence reads
  // (`status = 'failed'|'queued' AND created_at >= now() - 30d`). Partial on
  // status rather than a (status, created_at) composite: under forced RLS as
  // breeze_app only leakproof operators become index conditions, and enum_eq
  // is not — the predicate is proven statically instead. See the migration.
  statusCreatedIdx: index('idx_patch_job_results_status_created')
    .on(table.createdAt)
    .where(sql`status IN ('failed', 'queued')`),
  // #4223: latest attempt per (device, patch) for the patch list / device
  // patches install-failure overlay (services/patchInstallFailures.ts).
  devicePatchCreatedIdx: index('idx_patch_job_results_device_patch_created')
    .on(table.deviceId, table.patchId, table.createdAt),
  // #4342 W5 retention (2027-01-23-130000, built CONCURRENTLY): the age scan
  // over every status (jobs/historyRetention/patchAndPosture.ts).
  createdIdx: index('patch_job_results_created_idx').on(table.createdAt)
}));

export const patchRollbacks = pgTable('patch_rollbacks', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  patchId: uuid('patch_id').notNull().references(() => patches.id),
  originalJobId: uuid('original_job_id').references(() => patchJobs.id, { onDelete: 'set null' }),
  reason: text('reason'),
  status: patchRollbackStatusEnum('status').notNull().default('pending'),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  output: text('output'),
  errorMessage: text('error_message'),
  initiatedBy: uuid('initiated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull()
});

export const patchComplianceReports = pgTable('patch_compliance_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  requestedBy: uuid('requested_by').references(() => users.id),
  status: patchComplianceReportStatusEnum('status').notNull().default('pending'),
  format: patchComplianceReportFormatEnum('format').notNull().default('csv'),
  source: patchSourceEnum('source'),
  severity: patchSeverityEnum('severity'),
  executionScopeVersion: integer('execution_scope_version'),
  executionScopeKind: varchar('execution_scope_kind', { length: 32 }),
  executionScopeSiteIds: uuid('execution_scope_site_ids').array(),
  executionScopeUserId: uuid('execution_scope_user_id'),
  executionScopeFingerprint: varchar('execution_scope_fingerprint', { length: 64 }),
  executionScopeCapturedAt: timestamp('execution_scope_captured_at', { withTimezone: true }),
  executionScopePrincipalKind: text('execution_scope_principal_kind')
    .$type<'user' | 'system' | 'portal_user'>(),
  summary: jsonb('summary'),
  rowCount: integer('row_count'),
  outputPath: text('output_path'),
  errorMessage: text('error_message'),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});
