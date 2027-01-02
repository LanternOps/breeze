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
  bigint,
  index,
  uniqueIndex,
  unique,
  check,
  foreignKey,
  primaryKey,
  customType,
  type PgTableExtraConfig,
  type AnyPgColumn,
  smallint,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations, partners } from './orgs';
import { devices, deviceCommands } from './devices';
import { users } from './users';
import { configPolicyFeatureLinks, backupModeEnum } from './configurationPolicies';
import { storageEncryptionKeys } from './storageEncryption';
import { BACKUP_SNAPSHOT_ID_MAX_LENGTH } from './backupConstants';
import {
  recoveryAuthorizationSubjectChecks,
  recoveryAuthorizationSubjectColumns,
} from './recoveryAuthorizationSubject';
import {
  openBackupProviderConfig,
  sealBackupProviderConfig,
} from '../../services/backupProviderConfigSealing';

/**
 * jsonb whose credential fields are sealed with the application secret key on
 * the way to the database and opened on the way back
 * (services/backupProviderConfigSealing.ts). Same driver mapping as Drizzle's
 * own jsonb otherwise.
 */
const sealedBackupProviderConfig = customType<{ data: unknown; driverData: unknown }>({
  dataType() {
    return 'jsonb';
  },
  toDriver(value) {
    return JSON.stringify(sealBackupProviderConfig(value));
  },
  fromDriver(value) {
    let parsed = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value);
      } catch {
        parsed = value;
      }
    }
    return openBackupProviderConfig(parsed);
  },
});

export const backupProviderEnum = pgEnum('backup_provider', [
  'local',
  's3',
  'azure_blob',
  'google_cloud',
  'backblaze',
]);

export const backupTypeEnum = pgEnum('backup_type', [
  'file',
  'system_image',
  'database',
  'application',
]);

export const backupStatusEnum = pgEnum('backup_status', [
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled',
  'partial',
  // #5396: a run that produced a restorable snapshot but had one or more file
  // failures under the #3000 partial threshold. `completed` means every file
  // was read. Added by 2026-11-02-100900-backup-status-completed-with-errors.sql.
  'completed_with_errors',
  'checkpointed',
]);

/**
 * The two non-terminal `backup_status` values. A job in one of these is still
 * in-flight and may legitimately accept a progress update or a terminal result;
 * the others (completed / completed_with_errors / failed / cancelled / partial)
 * are terminal.
 *
 * Single source of truth for the "terminal vs in-flight" invariant over
 * backupStatusEnum — imported by both services/backupProgress.ts and
 * services/backupResultPersistence.ts so the invariant is defined exactly once,
 * co-located with the enum it partitions.
 */
export const IN_FLIGHT_BACKUP_JOB_STATUSES = ['pending', 'running'] as const;

/**
 * The terminal `backup_status` values that left behind a usable restore point.
 *
 * `partial` belongs here (#3000). A partial run lost a disproportionate share
 * of its data — which is why it is not `completed` and why it raises a
 * dashboard attention item — but it DID produce a real, restorable snapshot
 * with a backup_snapshots row. Anything asking "does this device have a recent
 * restore point?" (RPO/SLA, recovery readiness, verification eligibility,
 * last-successful-backup reporting) must therefore count it.
 *
 * The distinction matters most in the negative: excluding `partial` here would
 * make the SLA worker raise `missed_backup` — whose text asserts that no
 * successful backup completed in the window — for a device that demonstrably
 * has a snapshot, AND leave that breach permanently unresolvable, because
 * breach auto-resolution keys on the very same query. Use the job's own status
 * (or attentionItems) to express "degraded"; do not express it by pretending
 * no backup exists.
 */
export const RESTORABLE_BACKUP_JOB_STATUSES = ['completed', 'completed_with_errors', 'partial'] as const;

/**
 * The terminal `backup_status` values a run lands in when it produced a
 * snapshot but at least one file failed (#5396): `completed_with_errors` under
 * the 10% threshold, `partial` over it. Both are restorable (see above) but
 * neither is a clean `completed`, so every surface that colours a run must
 * render them as degraded, never green.
 */
export const DEGRADED_BACKUP_JOB_STATUSES = ['completed_with_errors', 'partial'] as const;

// A terminal slice. Its snapshot needs separate promotion and indexing.
export const SEED_CHECKPOINT_JOB_STATUSES = ['checkpointed'] as const;

/**
 * Marker the stale-backup-job reaper (jobs/staleCommandReaper.ts) stamps into a
 * reaped job's `error_log`. The result-persistence path reads it to distinguish
 * a "failed-because-reaped" job from a user `cancelled` job or a genuine
 * agent-reported failure, so a late-but-genuine `completed` result can still be
 * recorded (flipping failed→completed) instead of stranding its already-uploaded
 * snapshot in the bucket with no backup_snapshots row. Contains no LIKE
 * metacharacters (`%` / `_`) so it is safe to match with a plain `LIKE`.
 */
export const STALE_BACKUP_REAP_MARKER = '[stale-backup-reaper]';

export { BACKUP_SNAPSHOT_ID_MAX_LENGTH } from './backupConstants';

export const backupJobTypeEnum = pgEnum('backup_job_type', [
  'scheduled',
  'manual',
  'incremental',
]);

export const restoreTypeEnum = pgEnum('restore_type', [
  'full',
  'selective',
  'bare_metal',
]);

export const backupConfigs = pgTable(
  'backup_configs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    name: varchar('name', { length: 200 }).notNull(),
    type: backupTypeEnum('type').notNull(),
    provider: backupProviderEnum('provider').notNull(),
    // Credentials inside are sealed on write and opened on read by the column
    // type, so every Drizzle reader sees plaintext and the row holds ciphertext.
    providerConfig: sealedBackupProviderConfig('provider_config').notNull(),
    schedule: jsonb('schedule'),
    retention: jsonb('retention'),
    providerCapabilities: jsonb('provider_capabilities'),
    providerCapabilitiesCheckedAt: timestamp('provider_capabilities_checked_at'),
    compression: boolean('compression').notNull().default(true),
    encryption: boolean('encryption').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    // The org's default destination. Partner-wide config policies cannot pin
    // one org's credentials, so their backup links resolve to the device
    // org's default config at job-creation time. At most one per org
    // (partial unique index).
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    /**
     * Bumped on every PATCH (site-ceiling gate contract §3). Snapshotted onto
     * the queued job / backup_jobs row at schedule time and compared at
     * dispatch by backupWorker; mismatch fails the job closed
     * (`backup_config_changed`) instead of dispatching against a
     * since-edited destination, and the scheduler re-enqueues against the
     * new generation.
     */
    approvalGeneration: integer('approval_generation').notNull().default(1),
  },
  (table) => ({
    orgIdIdx: index('backup_configs_org_id_idx').on(table.orgId),
    typeIdx: index('backup_configs_type_idx').on(table.type),
    providerIdx: index('backup_configs_provider_idx').on(table.provider),
    activeIdx: index('backup_configs_active_idx').on(table.isActive),
    orgDefaultUq: uniqueIndex('backup_configs_org_default_uq')
      .on(table.orgId)
      .where(sql`is_default`),
    // #11736: target of backup_tree_checkpoints_config_org_fk, so a checkpoint
    // can only name a config of its own org.
    idOrgUq: unique('backup_configs_id_org_uq').on(table.id, table.orgId),
  })
);

// Backup selection profiles ("what to protect" for a device class) — the
// Cove-style entity from docs/superpowers/specs/backup/2026-07-13-backup-profiles-design.md.
// Dual-ownership per epic #2135: org_id XOR partner_id (CHECK + dual-axis RLS
// live in 2026-07-13-backup-profiles.sql). `selections` enables any subset of
// source types — keys match backup_mode_enum (file / system_image / mssql /
// hyperv), each with per-source options; shape validated by
// backupProfileSelectionsSchema in @breeze/shared.
export const backupProfiles = pgTable(
  'backup_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').references(() => organizations.id),
    partnerId: uuid('partner_id').references(() => partners.id),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    selections: jsonb('selections').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    orgIdIdx: index('backup_profiles_org_id_idx').on(table.orgId),
    partnerIdIdx: index('backup_profiles_partner_id_idx').on(table.partnerId),
    activeIdx: index('backup_profiles_active_idx').on(table.isActive),
  })
);

export const backupPolicies = pgTable(
  'backup_policies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    configId: uuid('config_id')
      .notNull()
      .references(() => backupConfigs.id),
    name: varchar('name', { length: 200 }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    schedule: jsonb('schedule').notNull(),
    retention: jsonb('retention').notNull(),
    targets: jsonb('targets').notNull(),
    gfsConfig: jsonb('gfs_config'),
    legalHold: boolean('legal_hold').default(false),
    legalHoldReason: text('legal_hold_reason'),
    bandwidthLimitMbps: integer('bandwidth_limit_mbps'),
    backupWindowStart: varchar('backup_window_start', { length: 5 }),
    backupWindowEnd: varchar('backup_window_end', { length: 5 }),
    priority: integer('priority').default(50),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    configIdIdx: index('backup_policies_config_id_idx').on(table.configId),
    orgIdIdx: index('backup_policies_org_id_idx').on(table.orgId),
    enabledIdx: index('backup_policies_enabled_idx').on(table.enabled),
  })
);

export const backupJobs = pgTable(
  'backup_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    configId: uuid('config_id')
      .notNull()
      .references(() => backupConfigs.id),
    policyId: uuid('policy_id').references(() => backupPolicies.id),
    // SET NULL (not cascade): feature_link_id is nullable and backup_jobs are
    // execution/audit history with a lifecycle independent of the policy link —
    // removing the Backup feature must not destroy backup history (or the only
    // rows tracking objects already in storage). Unlinking just detaches. The
    // job's own children (snapshots/verifications) DO cascade from the job below.
    featureLinkId: uuid('feature_link_id').references(() => configPolicyFeatureLinks.id, {
      onDelete: 'set null',
    }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id),
    status: backupStatusEnum('status').notNull().default('pending'),
    type: backupJobTypeEnum('type').notNull().default('scheduled'),
    // Profile fan-out (spec 2026-07-13): a profile with N enabled selections
    // creates N jobs per occurrence, each carrying its own mode + targets so
    // dispatch doesn't depend on the (mutable) settings row. NULL = legacy
    // job; dispatch falls back to reading the feature link's settings.
    backupMode: backupModeEnum('backup_mode'),
    seedSeriesId: uuid('seed_series_id'),
    seedOrdinal: integer('seed_ordinal'),
    seedSliceKind: text('seed_slice_kind'),
    seedBaseEpoch: integer('seed_base_epoch'),
    seedResult: jsonb('seed_result'),
    modeTargets: jsonb('mode_targets'),
    // timestamptz to match last_progress_at below: the stale reaper COALESCEs
    // started_at with last_progress_at, which is only correct when both carry
    // timezone. Aligned by migration 2026-08-02-align-backup-jobs-timestamptz.sql.
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    totalSize: bigint('total_size', { mode: 'number' }),
    // In flight: bytes processed toward total_size (agent `current`, referenced
    // files included) so the progress bar advances. On completion: bytes
    // actually uploaded this run — total_size minus referenced_size — set
    // from the terminal result (#5410). A run that ends in failure keeps its
    // last mid-run value; only a successful terminal result finalizes it.
    transferredSize: bigint('transferred_size', { mode: 'number' }),
    fileCount: integer('file_count'),
    errorCount: integer('error_count'),
    errorLog: text('error_log'),
    snapshotId: varchar('snapshot_id', { length: BACKUP_SNAPSHOT_ID_MAX_LENGTH }),
    vssMetadata: jsonb('vss_metadata'),
    backupType: backupTypeEnum('backup_type').default('file'),
    // Live-progress columns (stall detection + UI progress/speed), #2798.
    // Two clocks, deliberately separate:
    //  - last_keepalive_at: LIVENESS. Bumped by every backup_progress WS
    //    message (including the agent's 30s keepalive, which re-sends
    //    unchanged counters) and by the async started/queued ack. NULL means
    //    the agent never sent a lifecycle signal (legacy agent). Also the
    //    "has the helper spoken yet" marker for the queue lifecycle guards.
    //  - last_progress_at: PROGRESS. Advanced only when transferred_size,
    //    file_count, verified_size or verified_files actually increases. The
    //    stale reaper's no-transfer rule keys on it; before #2798 it was
    //    bumped by the keepalive too, which made the stall rule unreachable
    //    for a live-but-wedged agent.
    lastProgressAt: timestamp('last_progress_at', { withTimezone: true }),
    lastKeepaliveAt: timestamp('last_keepalive_at', { withTimezone: true }),
    // #11013: until when a scheduled job that found its device offline may still
    // run on the next agent connect. Set only while the job waits; see
    // jobs/backupCatchUp.ts for its lifecycle.
    catchUpUntil: timestamp('catch_up_until', { withTimezone: true }),
    // #11013: backup_configs.approval_generation the waiting job was queued
    // against (site-ceiling gate contract §3). NULL for a job queued without one.
    catchUpConfigGeneration: integer('catch_up_config_generation'),
    totalFiles: integer('total_files'),
    // In flight only (#11014): files, and their source bytes, the agent has
    // finished CHECKING before deciding whether to upload them — the resume
    // pass over the checkpoint journal and the dedupe pre-pass re-hash.
    // Their increase advances last_progress_at, so a multi-hour resume of a
    // large interrupted snapshot is not reaped as wedged. NULL = the agent
    // never reported them (older agent, or nothing needed checking).
    verifiedSize: bigint('verified_size', { mode: 'number' }),
    verifiedFiles: integer('verified_files'),
    // Incremental-backup dedup stats: files/bytes referenced from a prior
    // snapshot instead of re-transferred this run. NULL = agent didn't report
    // dedup (legacy agent, or nothing was referenced).
    referencedSize: bigint('referenced_size', { mode: 'number' }),
    referencedFiles: integer('referenced_files'),
    // D18 W01 (#5429/§3.1): server-chosen incremental-dedupe base for this
    // run. Deliberately NOT a FK — a pin must survive independent of the base
    // row's own lifecycle; retention checks this column directly.
    baseSnapshotId: varchar('base_snapshot_id', { length: 255 }),
    // Fixed publish deadline, set once for EVERY dispatched job of any backup
    // type (base or not): at dispatch, or at creation for a SQL Server or
    // Hyper-V backup started by hand. Never renewed (no delivery channel
    // exists to renew it on progress). Until it passes, a success may still be
    // recorded on a job the reaper gave up. A base pin is live while
    // status IN ('pending','running') OR
    // publish_lease_expires_at + BACKUP_PUBLISH_MARGIN_MS > now().
    publishLeaseExpiresAt: timestamp('publish_lease_expires_at', { withTimezone: true }),
    // D18 W01 (#5429/§3.6): the identity of the providerConfig actually
    // placed in the DISPATCH payload — stamped once, at dispatch, regardless
    // of whether a base was found. Copied onto backup_snapshots.storageIdentity
    // at publication so GC groups by write-time identity, not the config's
    // possibly-since-edited current one.
    storageIdentity: text('storage_identity'),
    // #11027: why dispatch gave this file/system_image run no incremental base,
    // one of BACKUP_FULL_RUN_REASONS (@breeze/shared). NULL = the run had a base,
    // the mode has no base concept (hyperv/mssql), or it predates this column.
    fullBackupReason: varchar('full_backup_reason', { length: 64 }),
    // When a worker took this job's dispatch, stamped before anything is sent.
    // One dispatch per job: a second delivery finds it and stops. Never taken
    // over: whether the command went out cannot be known, and a second one
    // would replace the storage access of a running backup. A job whose worker
    // died here ends through the reaper's pending limit.
    dispatchClaimedAt: timestamp('dispatch_claimed_at', { withTimezone: true }),
    // The device's terminal result, stored before it is acknowledged and
    // cleared once recorded (services/backupReceivedResult.ts). JSON as text.
    // Leave it out of list reads: it can hold a file list of up to 5 MB.
    receivedResult: text('received_result'),
    // Set with it and never cleared: a second copy of the result is ignored.
    resultReceivedAt: timestamp('result_received_at', { withTimezone: true }),
    // How often the stored result went to the queue, and when to look again (jobs/backupResultSweep.ts).
    resultTries: smallint('result_tries'),
    resultNextTryAt: timestamp('result_next_try_at', { withTimezone: true }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    seedSliceKindChk: check('backup_jobs_seed_slice_kind_chk', sql`${table.seedSliceKind} IN ('seed', 'reconcile')`),
    seedSeriesIdx: index('backup_jobs_seed_series_idx').on(table.seedSeriesId)
      .where(sql`${table.seedSeriesId} IS NOT NULL`),
    // The first part of each later series (services/backupSeedProtection.ts).
    laterSeriesIdx: index('backup_jobs_later_series_idx').on(table.seedSeriesId)
      .where(sql`${table.status} = 'checkpointed' AND ${table.seedOrdinal} = 1 AND ${table.baseSnapshotId} IS NOT NULL AND ${table.seedSeriesId} IS NOT NULL`),
    seedSeriesFk: foreignKey({
      name: 'backup_jobs_seed_series_org_fk',
      columns: [table.seedSeriesId, table.orgId],
      foreignColumns: [backupSeedSeries.id, backupSeedSeries.orgId],
    }).onDelete('set null'),
    orgIdIdx: index('backup_jobs_org_id_idx').on(table.orgId),
    configIdIdx: index('backup_jobs_config_id_idx').on(table.configId),
    policyIdIdx: index('backup_jobs_policy_id_idx').on(table.policyId),
    deviceIdIdx: index('backup_jobs_device_id_idx').on(table.deviceId),
    statusIdx: index('backup_jobs_status_idx').on(table.status),
    startedAtIdx: index('backup_jobs_started_at_idx').on(table.startedAt),
    // #3006: probed by the mid-run registration path and by the cross-tenant
    // claim lookup in backupSnapshotReconcile. Partial index — see
    // migrations/2026-08-09-backup-jobs-snapshot-id-index.sql.
    snapshotIdIdx: index('backup_jobs_snapshot_id_idx')
      .on(table.snapshotId)
      .where(sql`snapshot_id IS NOT NULL`),
    createdAtIdx: index('backup_jobs_created_at_idx').on(table.createdAt),
    // The sweep of stored results (jobs/backupResultSweep.ts).
    receivedResultIdx: index('backup_jobs_received_result_idx')
      .on(table.resultNextTryAt)
      .where(sql`received_result IS NOT NULL`),
    // D18 W01 (#5429/§3.1): matches migration 160201's
    // backup_jobs_base_snapshot_id_idx.
    baseSnapshotIdIdx: index('backup_jobs_base_snapshot_id_idx')
      .on(table.baseSnapshotId)
      .where(sql`base_snapshot_id IS NOT NULL`),
    // #11772: the backup_destination health source's broken query (unsuccessful
    // jobs in the lookback) and its per-config evidence read. Migration
    // 2027-01-24-100000-backup-jobs-destination-health-indexes.sql.
    unsuccessfulCompletedAtIdx: index('backup_jobs_unsuccessful_completed_at_idx')
      .on(table.completedAt, table.configId)
      .where(sql`status IN ('failed', 'partial', 'completed_with_errors')`),
    configCompletedAtIdx: index('backup_jobs_config_completed_at_idx').on(table.configId, table.completedAt),
    // #11013: probed on every agent connect; holds deferred rows only.
    catchUpDeviceIdx: index('backup_jobs_catch_up_device_idx')
      .on(table.deviceId)
      .where(sql`status = 'pending' AND catch_up_until IS NOT NULL`),
  })
);

/**
 * Snapshot file index checkpoint (#11736 step 2): a full entry set owned by one
 * backup lineage of one device, shared by that lineage's `delta` snapshots.
 * Derived data, rebuildable from the source manifest. Tenancy shape 1 (direct
 * org_id). Migration 2027-01-31-120000-backup-tree-checkpoints.sql also owns
 * the composite FKs' deferral (config: DEFERRABLE INITIALLY IMMEDIATE; device:
 * DEFERRABLE INITIALLY DEFERRED), which Drizzle cannot declare.
 *
 * On a device org move the header is deleted, not restamped:
 * backup_tree_checkpoints_config_org_fk names a SOURCE-org config. The AFTER
 * UPDATE OF org_id trigger breeze_device_moved_backup_tree_checkpoints deletes
 * it on every move path; CORE_DEVICE_ORG_MOVE_DELETE_TABLES is the app's
 * fallback. backup_tree_checkpoints_device_org_fk pins the header's org to its
 * device's org and deletes the header with its device.
 */
export const backupTreeCheckpoints = pgTable(
  'backup_tree_checkpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    // FK: backup_tree_checkpoints_device_org_fk below (composite, with org_id).
    deviceId: uuid('device_id').notNull(),
    configId: uuid('config_id').notNull(),
    // Lineage key (R5), with org, device and config.
    storageIdentity: text('storage_identity').notNull(),
    backupType: backupTypeEnum('backup_type').notNull(),
    keyLayout: text('key_layout').notNull(),
    keyPrefix: text('key_prefix'),
    entryCount: integer('entry_count').notNull(),
    // Provenance only, not an FK: the source snapshot retires independently.
    sourceSnapshotDbId: uuid('source_snapshot_db_id'),
    sourceManifestSha256: text('source_manifest_sha256').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    lastReferencedAt: timestamp('last_referenced_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    lineageIdx: index('backup_tree_checkpoints_lineage_idx').on(
      table.deviceId,
      table.configId,
      table.storageIdentity,
      table.createdAt.desc(),
    ),
    orgIdIdx: index('backup_tree_checkpoints_org_id_idx').on(table.orgId),
    // Target of backup_snapshots_file_index_checkpoint_fk.
    idOrgDeviceUq: unique('backup_tree_checkpoints_id_org_device_uq').on(table.id, table.orgId, table.deviceId),
    entryCountChk: check('backup_tree_checkpoints_entry_count_chk', sql`${table.entryCount} >= 0`),
    configOrgFk: foreignKey({
      name: 'backup_tree_checkpoints_config_org_fk',
      columns: [table.configId, table.orgId],
      foreignColumns: [backupConfigs.id, backupConfigs.orgId],
    }).onDelete('cascade'),
    deviceOrgFk: foreignKey({
      name: 'backup_tree_checkpoints_device_org_fk',
      columns: [table.deviceId, table.orgId],
      foreignColumns: [devices.id, devices.orgId],
    }).onDelete('cascade'),
  })
);

/**
 * The entries of a checkpoint. No org_id: parent-join RLS through the header,
 * the shape backup_snapshot_files has. No id and no created_at, to keep rows
 * small. `entryNo` is what a delta snapshot's tombstone names, because
 * source_path is not unique within a manifest.
 */
export const backupTreeCheckpointEntries = pgTable(
  'backup_tree_checkpoint_entries',
  {
    checkpointId: uuid('checkpoint_id')
      .notNull()
      .references(() => backupTreeCheckpoints.id, { onDelete: 'cascade' }),
    entryNo: integer('entry_no').notNull(),
    sourcePath: text('source_path').notNull(),
    backupPath: text('backup_path').notNull(),
    size: bigint('size', { mode: 'number' }),
    modifiedAt: timestamp('modified_at'),
    kind: text('kind').$type<SnapshotEntryKind>(),
  },
  (table) => ({
    pk: primaryKey({ name: 'backup_tree_checkpoint_entries_pkey', columns: [table.checkpointId, table.entryNo] }),
    checkpointSourceIdx: index('backup_tree_checkpoint_entries_checkpoint_source_idx').on(
      table.checkpointId,
      table.sourcePath,
    ),
    checkpointBackupPathIdx: index('backup_tree_checkpoint_entries_checkpoint_backup_path_idx').on(
      table.checkpointId,
      table.backupPath,
    ),
  })
);

export const backupSnapshots = pgTable(
  'backup_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    jobId: uuid('job_id')
      .notNull()
      .references(() => backupJobs.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id),
    configId: uuid('config_id').references(() => backupConfigs.id),
    snapshotId: varchar('snapshot_id', { length: BACKUP_SNAPSHOT_ID_MAX_LENGTH }).notNull(),
    seedSeriesId: uuid('seed_series_id'),
    seedOrdinal: integer('seed_ordinal'),
    coverageKind: text('coverage_kind'),
    captureStartedAt: timestamp('capture_started_at', { withTimezone: true }),
    captureEndedAt: timestamp('capture_ended_at', { withTimezone: true }),
    cutoffAt: timestamp('cutoff_at', { withTimezone: true }),
    seedPromotedAt: timestamp('seed_promoted_at', { withTimezone: true }),
    seedDroppedAt: timestamp('seed_dropped_at', { withTimezone: true }),
    label: varchar('label', { length: 200 }),
    location: text('location'),
    timestamp: timestamp('timestamp').defaultNow().notNull(),
    size: bigint('size', { mode: 'number' }),
    fileCount: integer('file_count'),
    isIncremental: boolean('is_incremental').notNull().default(false),
    // ON DELETE SET NULL (2026-10-15-140004): an incremental snapshot's
    // parent pointer must not block the parent's own retention deletion —
    // see the migration and deleteSnapshotRow's comment above for the D17
    // history/lineage rationale.
    parentSnapshotId: uuid('parent_snapshot_id').references(
      (): AnyPgColumn => backupSnapshots.id,
      { onDelete: 'set null' }
    ),
    expiresAt: timestamp('expires_at'),
    metadata: jsonb('metadata'),
    storageTier: varchar('storage_tier', { length: 30 }),
    isImmutable: boolean('is_immutable').default(false),
    immutableUntil: timestamp('immutable_until'),
    legalHold: boolean('legal_hold').default(false),
    legalHoldReason: text('legal_hold_reason'),
    immutabilityEnforcement: varchar('immutability_enforcement', { length: 20 }),
    requestedImmutabilityEnforcement: varchar('requested_immutability_enforcement', { length: 20 }),
    immutabilityFallbackReason: text('immutability_fallback_reason'),
    encryptionKeyId: uuid('encryption_key_id').references(() => storageEncryptionKeys.id),
    checksumSha256: varchar('checksum_sha256', { length: 64 }),
    gfsTags: jsonb('gfs_tags'),
    backupType: backupTypeEnum('backup_type').default('file'),
    hardwareProfile: jsonb('hardware_profile'),
    systemStateManifest: jsonb('system_state_manifest'),
    // D18 W01 (#5429/§3.6): copied from the owning job's storageIdentity at
    // publication (or by reconcile from the adoptable job). Nullable FOREVER
    // — the W02 sweep self-heals a NULL row from the storage listing; there
    // is no follow-up NOT NULL migration.
    storageIdentity: text('storage_identity'),
    // Key root the snapshot's objects live under (#7081): 'legacy_flat' +
    // NULL prefix (snapshots/<snapshotId>/...) or 'prefixed_flat' + the
    // normalized destination prefix (<prefix>/snapshots/<snapshotId>/...).
    // Copied from the id's reservation at publish and immutable (DB
    // triggers). Readers refuse any other value (services/backupKeyLayout.ts).
    keyLayout: text('key_layout').notNull().default('legacy_flat'),
    keyPrefix: text('key_prefix'),
    // Bare-metal recovery (W01): disk layout captured at run time and the
    // guard verdict. NULL verdict = not assessed (file-only run / old agent).
    layoutManifest: jsonb('layout_manifest'),
    bareMetalRestorable: boolean('bare_metal_restorable'),
    bareMetalReasons: text('bare_metal_reasons').array(),
    // W09 (#6464): server-verified file index. 'complete' is the ONLY state
    // that authorizes an external-reference download — see
    // services/backupSnapshotFileIndex.ts and services/recoveryDownloadService.ts.
    fileIndexStatus: text('file_index_status').notNull().default('none'),
    fileIndexManifestSha256: text('file_index_manifest_sha256'),
    fileIndexHydratedAt: timestamp('file_index_hydrated_at', { withTimezone: true }),
    fileIndexExternalCount: integer('file_index_external_count'),
    fileIndexError: text('file_index_error'),
    // Snapshot attestation projection for display and reports (see
    // schema/backupSnapshotAttestations.ts). Restore decisions read the
    // attestation row, never this column. 'unattested_legacy' = produced
    // by a helper that does not report attestations; never backfilled.
    integrityStatus: text('integrity_status').notNull().default('unattested_legacy'),
    // How the row came to exist: 'agent_result' (an authenticated result for a
    // dispatched job), 'reconcile' (adopted from storage) or
    // 'agent_result_after_reconcile' (a reconciled row whose producing
    // device's own result arrived later). NULL = created before this column.
    resultProvenance: text('result_provenance'),
    // #11736 step 2: 'rows' = this snapshot's backup_snapshot_files rows are its
    // whole tree (every snapshot before step 2, permanently). 'delta' = its tree
    // is the checkpoint's entries it does not tombstone plus its own rows; the
    // pointer is set exactly then (backup_snapshots_file_index_checkpoint_chk).
    // A change of org_id or device_id resets a delta snapshot to 'rows' with no
    // rows (breeze_backup_snapshot_file_index_tenancy_reset()).
    fileIndexFormat: text('file_index_format').$type<'rows' | 'delta'>().notNull().default('rows'),
    fileIndexCheckpointId: uuid('file_index_checkpoint_id'),
  },
  (table) => ({
    idOrgUq: uniqueIndex('backup_snapshots_id_org_uq').on(table.id, table.orgId),
    coverageKindChk: check('backup_snapshots_coverage_kind_chk',
      sql`${table.coverageKind} IN ('seed_checkpoint', 'selection_complete')`),
    seedSeriesIdx: index('backup_snapshots_seed_series_idx').on(table.seedSeriesId)
      .where(sql`${table.seedSeriesId} IS NOT NULL`),
    // Final parts that wait for their check (services/backupSeedProtection.ts).
    waitingPartIdx: index('backup_snapshots_waiting_part_idx').on(table.seedSeriesId)
      .where(sql`${table.coverageKind} = 'selection_complete' AND ${table.seedPromotedAt} IS NULL AND ${table.seedSeriesId} IS NOT NULL`),
    seedSeriesFk: foreignKey({
      name: 'backup_snapshots_seed_series_org_fk',
      columns: [table.seedSeriesId, table.orgId],
      foreignColumns: [backupSeedSeries.id, backupSeedSeries.orgId],
    }).onDelete('set null'),
    orgIdIdx: index('backup_snapshots_org_id_idx').on(table.orgId),
    jobIdIdx: index('backup_snapshots_job_id_idx').on(table.jobId),
    deviceIdIdx: index('backup_snapshots_device_id_idx').on(table.deviceId),
    snapshotIdIdx: index('backup_snapshots_snapshot_id_idx').on(
      table.snapshotId
    ),
    parentSnapshotIdIdx: index('backup_snapshots_parent_snapshot_id_idx').on(
      table.parentSnapshotId
    ),
    // SEC follow-up: DB-enforced guarantee that two runs cannot claim the
    // same snapshot id against the same storage destination, regardless of
    // which org's RLS context the write runs under. See migration
    // 2026-11-05-100300-backup-snapshots-storage-identity-snapshot-id-uq.sql
    // for the scope rationale (storage_identity, not a bare global id) and
    // the partial-index rationale (storageIdentity is nullable forever).
    storageIdentitySnapshotIdUq: uniqueIndex(
      'backup_snapshots_storage_identity_snapshot_id_uq'
    ).on(table.storageIdentity, table.snapshotId).where(
      sql`${table.storageIdentity} IS NOT NULL`
    ),
    // Storage GC looks up rows with a non-default layout on every run; almost
    // every row is 'legacy_flat', so the partial index stays tiny.
    keyLayoutNonDefaultIdx: index('backup_snapshots_key_layout_non_default_idx')
      .on(table.keyLayout)
      .where(sql`${table.keyLayout} <> 'legacy_flat'`),
    // Serves the RESTRICT check and checkpoint GC's "no snapshot references it".
    fileIndexCheckpointIdx: index('backup_snapshots_file_index_checkpoint_idx')
      .on(table.fileIndexCheckpointId)
      .where(sql`${table.fileIndexCheckpointId} IS NOT NULL`),
    fileIndexFormatChk: check(
      'backup_snapshots_file_index_format_chk',
      sql`${table.fileIndexFormat} IN ('rows', 'delta')`,
    ),
    fileIndexCheckpointChk: check(
      'backup_snapshots_file_index_checkpoint_chk',
      sql`(${table.fileIndexFormat} = 'delta') = (${table.fileIndexCheckpointId} IS NOT NULL)`,
    ),
    // R4: a snapshot pins its checkpoint; no reference count. Composite so it can
    // only name a checkpoint of its own org and device.
    fileIndexCheckpointFk: foreignKey({
      name: 'backup_snapshots_file_index_checkpoint_fk',
      columns: [table.fileIndexCheckpointId, table.orgId, table.deviceId],
      foreignColumns: [backupTreeCheckpoints.id, backupTreeCheckpoints.orgId, backupTreeCheckpoints.deviceId],
    }).onDelete('restrict'),
  })
);

// Per-device operational state. The migration supplies FK deferral, column-list
// SET NULL and NULLS NOT DISTINCT on the partial selection index.
export const backupSeedSeries = pgTable(
  'backup_seed_series',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    deviceId: uuid('device_id').notNull(),
    configId: uuid('config_id').notNull(),
    featureLinkId: uuid('feature_link_id').references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
    backupMode: backupModeEnum('backup_mode'),
    storageIdentity: text('storage_identity').notNull(),
    layoutFingerprint: text('layout_fingerprint').notNull(),
    filterFingerprint: text('filter_fingerprint').notNull(),
    phase: text('phase').notNull(),
    hold: text('hold'),
    holdReason: text('hold_reason'),
    epoch: integer('epoch').notNull().default(0),
    baseSnapshotDbId: uuid('base_snapshot_db_id'),
    pendingSnapshotDbId: uuid('pending_snapshot_db_id'),
    nextOrdinal: integer('next_ordinal').notNull().default(1),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    reconcileAttempts: integer('reconcile_attempts').notNull().default(0),
    reconcileRemainingBytes: bigint('reconcile_remaining_bytes', { mode: 'number' }),
    windowSecondsSinceAdvance: integer('window_seconds_since_advance').notNull().default(0),
    filesInventoried: bigint('files_inventoried', { mode: 'number' }),
    bytesInventoried: bigint('bytes_inventoried', { mode: 'number' }),
    filesCovered: bigint('files_covered', { mode: 'number' }),
    bytesCovered: bigint('bytes_covered', { mode: 'number' }),
    outstandingFiles: bigint('outstanding_files', { mode: 'number' }),
    unknownSubtrees: bigint('unknown_subtrees', { mode: 'number' }),
    liveRoots: bigint('live_roots', { mode: 'number' }),
    inventoryComplete: boolean('inventory_complete').notNull().default(false),
    restartedFromBytes: bigint('restarted_from_bytes', { mode: 'number' }),
    closeReason: text('close_reason'),
    lastAdvanceAt: timestamp('last_advance_at', { withTimezone: true }),
    nextEligibleAt: timestamp('next_eligible_at', { withTimezone: true }),
    pendingSince: timestamp('pending_since', { withTimezone: true }),
    stalledSince: timestamp('stalled_since', { withTimezone: true }),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    protectedAt: timestamp('protected_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfig => ({
    idOrgUq: unique('backup_seed_series_id_org_uq').on(table.id, table.orgId),
    openUq: uniqueIndex('backup_seed_series_open_uq')
      .on(table.orgId, table.deviceId, table.configId, table.featureLinkId, table.backupMode)
      .where(sql`${table.closedAt} IS NULL`),
    deviceIdx: index('backup_seed_series_device_idx').on(table.deviceId),
    configIdx: index('backup_seed_series_config_idx').on(table.configId),
    featureLinkIdx: index('backup_seed_series_feature_link_idx').on(table.featureLinkId),
    baseIdx: index('backup_seed_series_base_idx').on(table.baseSnapshotDbId),
    pendingIdx: index('backup_seed_series_pending_idx').on(table.pendingSnapshotDbId),
    phaseChk: check('backup_seed_series_phase_chk',
      sql`${table.phase} IN ('inventorying', 'seeding', 'reconciling', 'protected', 'superseded')`),
    holdChk: check('backup_seed_series_hold_chk',
      sql`${table.hold} IN ('paused', 'waiting_for_window', 'stalled', 'helper_downgraded', 'unsupported_destination')`),
    deviceOrgFk: foreignKey({
      name: 'backup_seed_series_device_org_fk',
      columns: [table.deviceId, table.orgId],
      foreignColumns: [devices.id, devices.orgId],
    }).onDelete('cascade'),
    configOrgFk: foreignKey({
      name: 'backup_seed_series_config_org_fk',
      columns: [table.configId, table.orgId],
      foreignColumns: [backupConfigs.id, backupConfigs.orgId],
    }).onDelete('cascade'),
    baseSnapshotFk: foreignKey({
      name: 'backup_seed_series_base_snapshot_org_fk',
      columns: [table.baseSnapshotDbId, table.orgId],
      foreignColumns: [backupSnapshots.id, backupSnapshots.orgId],
    }).onDelete('set null'),
    pendingSnapshotFk: foreignKey({
      name: 'backup_seed_series_pending_snapshot_org_fk',
      columns: [table.pendingSnapshotDbId, table.orgId],
      foreignColumns: [backupSnapshots.id, backupSnapshots.orgId],
    }).onDelete('set null'),
  })
);

/** What a content-less `backup_snapshot_files` row is (#11235). */
export type SnapshotEntryKind = 'dir' | 'symlink';

export const backupSnapshotFiles = pgTable(
  'backup_snapshot_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    snapshotDbId: uuid('snapshot_db_id')
      .notNull()
      .references(() => backupSnapshots.id, { onDelete: 'cascade' }),
    sourcePath: text('source_path').notNull(),
    backupPath: text('backup_path').notNull(),
    size: bigint('size', { mode: 'number' }),
    modifiedAt: timestamp('modified_at'),
    // #11235: 'dir' / 'symlink' for a content-less entry (backupPath ''),
    // NULL for a regular file or a content-less row written before the
    // column existed. Written via contentlessEntryKind
    // (services/backupSnapshotEntryKind.ts).
    kind: text('kind').$type<SnapshotEntryKind>(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    // #11736 step 2: NULL = an entry of this snapshot. Set = a tombstone that
    // hides that entry of the snapshot's checkpoint (delta format only); its
    // backup_path is '' so it never names an object.
    checkpointEntryNo: integer('checkpoint_entry_no'),
  },
  (table) => ({
    // No snapshot_db_id-only index: backup_snapshot_files_snapshot_idx was dropped
    // (#11736 R8). This index leads with the same column and serves the FK
    // cascade from backup_snapshots and every reader.
    snapshotSourceIdx: index('backup_snapshot_files_snapshot_source_idx').on(table.snapshotDbId, table.sourcePath),
    // W09 (#6464): the download-authorization membership check
    // (authorizeExternalReference, Task 6) filters by (snapshot_db_id,
    // backup_path) — index it so a 100k-row snapshot's per-download
    // authorization stays an index lookup, not a sequential scan.
    snapshotBackupPathIdx: index('backup_snapshot_files_snapshot_backup_path_idx').on(table.snapshotDbId, table.backupPath),
  })
);

// W09 (#6464): verified provenance for every OLDER snapshot an incremental
// manifest references. Written only by hydrateSnapshotFileIndex
// (services/backupSnapshotFileIndex.ts) once the manifest has been read and
// every referenced origin snapshot verified (live row or retirement record,
// matching org/device/storage identity). Deliberately snapshot-keyed like
// backupSnapshotFiles — no org_id/device_id column of its own — and
// origin_org_id/origin_device_id are plain uuid columns, NOT FKs: provenance
// must survive the origin device's own deletion. See Part 0 §2.
export const backupSnapshotOrigins = pgTable(
  'backup_snapshot_origins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    snapshotDbId: uuid('snapshot_db_id')
      .notNull()
      .references(() => backupSnapshots.id, { onDelete: 'cascade' }),
    originSnapshotId: varchar('origin_snapshot_id', { length: BACKUP_SNAPSHOT_ID_MAX_LENGTH }).notNull(),
    originOrgId: uuid('origin_org_id').notNull(),
    originDeviceId: uuid('origin_device_id').notNull(),
    originStorageIdentity: text('origin_storage_identity').notNull(),
    originStoragePrefix: text('origin_storage_prefix'),
    provenance: text('provenance').notNull(),
    objectCount: integer('object_count').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    snapshotOriginUq: uniqueIndex('backup_snapshot_origins_snapshot_origin_uq').on(
      table.snapshotDbId,
      table.originSnapshotId,
    ),
    snapshotIdx: index('backup_snapshot_origins_snapshot_idx').on(table.snapshotDbId),
  })
);

export const backupSnapshotRetirementReasonEnum = pgEnum('backup_snapshot_retirement_reason', [
  'expired',
  'max_versions',
  'manual',
]);

// D18 W01 (#5429/§3.3): a durable tombstone written the instant retention
// deletes a backup_snapshots row. Age alone cannot distinguish "expired" from
// "orphan" and cannot stop reconcile re-adopting an expired prefix mid-sweep
// — see the design doc's "why" note. Shape 1 (plain org_id) tenancy.
export const backupSnapshotRetirements = pgTable(
  'backup_snapshot_retirements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    configId: uuid('config_id').references(() => backupConfigs.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
    snapshotId: varchar('snapshot_id', { length: BACKUP_SNAPSHOT_ID_MAX_LENGTH }).notNull(),
    storageIdentity: text('storage_identity').notNull(),
    backupType: backupTypeEnum('backup_type'),
    reason: backupSnapshotRetirementReasonEnum('reason').notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }).defaultNow().notNull(),
    // Set by the GC sweep (W02) once the prefix is confirmed empty. NULL =
    // not yet swept. Rows are pruned 30d after this is set.
    sweptAt: timestamp('swept_at', { withTimezone: true }),
    // Key root of the retired snapshot's objects (#7081); immutable.
    keyLayout: text('key_layout').notNull().default('legacy_flat'),
    keyPrefix: text('key_prefix'),
  },
  (table) => ({
    orgIdIdx: index('backup_snapshot_retirements_org_id_idx').on(table.orgId),
    storageIdentitySnapshotUq: uniqueIndex('backup_snapshot_retirements_identity_snapshot_uq').on(
      table.storageIdentity,
      table.snapshotId
    ),
    identitySweptIdx: index('backup_snapshot_retirements_identity_swept_idx').on(
      table.storageIdentity,
      table.sweptAt
    ),
  })
);

export const restoreJobs = pgTable(
  'restore_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    // Nullable + ON DELETE SET NULL (2026-10-15-140004): a restore job is
    // history and must survive its snapshot's retention deletion — see D17 /
    // deleteSnapshotRow's comment on backup_snapshots above.
    snapshotId: uuid('snapshot_id').references(() => backupSnapshots.id, {
      onDelete: 'set null',
    }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id),
    restoreType: restoreTypeEnum('restore_type').notNull(),
    targetPath: text('target_path'),
    selectedPaths: jsonb('selected_paths').$type<string[]>().default([]),
    status: backupStatusEnum('status').notNull().default('pending'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    restoredSize: bigint('restored_size', { mode: 'number' }),
    restoredFiles: integer('restored_files'),
    initiatedBy: uuid('initiated_by').references(() => users.id),
    targetConfig: jsonb('target_config'),
    recoveryTokenId: uuid('recovery_token_id'),
    commandId: uuid('command_id').references(() => deviceCommands.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    ...recoveryAuthorizationSubjectColumns(),
  },
  (table) => ({
    orgIdIdx: index('restore_jobs_org_id_idx').on(table.orgId),
    snapshotIdIdx: index('restore_jobs_snapshot_id_idx').on(table.snapshotId),
    deviceIdIdx: index('restore_jobs_device_id_idx').on(table.deviceId),
    statusIdx: index('restore_jobs_status_idx').on(table.status),
    authorizationClaimIdx: index('restore_jobs_authorization_claim_idx')
      .on(table.status, table.authorizationState)
      .where(sql`${table.status} IN ('pending', 'running')`),
    commandIdIdx: index('restore_jobs_command_id_idx').on(table.commandId),
    recoveryTokenUniqueIdx: uniqueIndex('restore_jobs_recovery_token_id_uniq').on(table.recoveryTokenId),
    ...recoveryAuthorizationSubjectChecks('restore_jobs', table),
  })
);
