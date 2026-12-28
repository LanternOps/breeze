import {
  pgTable,
  pgView,
  uuid,
  varchar,
  text,
  timestamp,
  jsonb,
  pgEnum,
  integer,
  boolean,
  real,
  index,
  uniqueIndex,
  primaryKey,
  check,
  foreignKey,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations, partners } from './orgs';
import { users } from './users';
import { alertSeverityEnum } from './alerts';
import { automationOnFailureEnum, policyEnforcementEnum } from './automations';
import { scripts } from './scripts';
import { eventLogLevelEnum } from './eventLogs';

export const configPolicyStatusEnum = pgEnum('config_policy_status', [
  'active',
  'inactive',
  'archived',
]);

export const configFeatureTypeEnum = pgEnum('config_feature_type', [
  'patch',
  'alert_rule',
  'backup',
  'security',
  'monitoring',
  'maintenance',
  'compliance',
  'automation',
  'event_log',
  'software_policy',
  'sensitive_data',
  'peripheral_control',
  'warranty',
  'helper',
  'remote_access',
  'pam',
  'onedrive_helper',
  'vulnerability',
  'device_lifecycle',
  // #5289. APPENDED, matching the migration's ADD VALUE order — drizzle-kit
  // compares enum value order, so inserting it mid-list reports phantom drift.
  // Deliberately the plural: 'monitoring' above is the service/process watch
  // feature and the two must never be confusable.
  'monitors',
  // #6856. APPENDED, matching the migration's ADD VALUE order.
  'hardware_monitoring',
  // #7455. APPENDED, matching the migration's ADD VALUE order.
  'time_sync',
  // #3834. APPENDED, matching the migration's ADD VALUE order.
  'workload_inventory',
  // #4609. APPENDED, matching the migration's ADD VALUE order.
  'system_protection',
  // #6960. APPENDED, matching the migration's ADD VALUE order.
  'security_agents',
  // #10100 — network-isolation containment tuning, inline-only, partner-wide
  'containment',
  // #11065 — vendor updates, inline-only, partner-wide. APPENDED, matching the migration.
  'oem_updates',
  // #10838 — Wake-on-LAN button mode, inline-only, partner-wide. APPENDED, matching the migration.
  'wake_on_lan',
]);

export const configAssignmentLevelEnum = pgEnum('config_assignment_level', [
  'partner',
  'organization',
  'site',
  'device_group',
  'device',
]);

export const backupModeEnum = pgEnum('backup_mode_enum', [
  'file',
  'hyperv',
  'mssql',
  'system_image',
]);

// A policy is owned by EITHER an org (orgId set, partnerId NULL — the original
// org-scoped shape) OR a partner (partnerId set, orgId NULL — "partner-wide /
// all orgs"). Exactly one axis is set per row; the CHECK constraint
// `configuration_policies_one_owner_chk` (migration 2026-06-27) enforces it.
export const configurationPolicies = pgTable('configuration_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  status: configPolicyStatusEnum('status').notNull().default('active'),
  // One-level, create-only inheritance parent (#5080). Lazy
  // `(): AnyPgColumn =>` self-reference. Default FK action (NO ACTION): a
  // parent with children cannot be deleted alone (the route maps that to a 409),
  // while an org cascade that deletes parent and children in ONE statement still
  // succeeds. Immutability and the ownership rule (same org, or partner-wide of
  // the org's partner; parent must itself be a root) are enforced by the
  // constraint trigger `configuration_policies_parent_guard`, migration
  // 2026-10-12-100000-config-policy-inheritance.sql.
  parentPolicyId: uuid('parent_policy_id').references((): AnyPgColumn => configurationPolicies.id),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  orgIdIdx: index('config_policies_org_id_idx').on(table.orgId),
  partnerIdIdx: index('config_policies_partner_id_idx').on(table.partnerId),
  statusIdx: index('config_policies_status_idx').on(table.status),
  parentPolicyIdIdx: index('config_policies_parent_policy_id_idx')
    .on(table.parentPolicyId)
    .where(sql`${table.parentPolicyId} IS NOT NULL`),
}));

// Coarse per-organization material clocks for desired-configuration exports.
// Child definition/value tables advance these clocks through database-owned
// triggers so an incremental traversal cannot miss a nested change.
export const partnerExportConfigurationOrgState = pgTable('partner_export_configuration_org_state', {
  resource: varchar('resource', { length: 40 }).notNull(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  updatedAt: timestamp('updated_at', { precision: 3 }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.resource, table.orgId] }),
  orgIdIdx: index('partner_export_configuration_org_state_org_id_idx').on(table.orgId),
}));

export const configPolicyFeatureLinks = pgTable('config_policy_feature_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  configPolicyId: uuid('config_policy_id').notNull().references(() => configurationPolicies.id, { onDelete: 'cascade' }),
  featureType: configFeatureTypeEnum('feature_type').notNull(),
  featurePolicyId: uuid('feature_policy_id'),
  inlineSettings: jsonb('inline_settings'),
  // Stored execution authority for device-execution effects a link enables
  // (today: `security` auto-quarantine). Same envelope as
  // sensitive_data_policies; owner = this link's policy. All NULL = none.
  // See services/securityScanQuarantineAuthority.ts.
  executionAuthorityVersion: integer('execution_authority_version'),
  executionAuthorityKind: varchar('execution_authority_kind', { length: 32 })
    .$type<'organization_restricted' | 'organization_unrestricted' | 'partner_unrestricted'>(),
  executionAuthoritySiteIds: uuid('execution_authority_site_ids').array(),
  executionAuthorityUserId: uuid('execution_authority_user_id'),
  executionAuthorityPrincipalKind: varchar('execution_authority_principal_kind', { length: 16 })
    .$type<'user' | 'system'>(),
  executionAuthorityFingerprint: varchar('execution_authority_fingerprint', { length: 64 }),
  executionAuthorityCapturedAt: timestamp('execution_authority_captured_at', { withTimezone: true }),
  executionAuthorityGeneration: uuid('execution_authority_generation'),
  // Links that existed before stored authority: 'grandfathered' = auto-
  // quarantine keeps working while the policy's `created_by` holds
  // devices:execute (checked live at dispatch); 'revoked' = that check failed
  // once, detect-only until re-approved. NULL for every link written since.
  executionAuthorityLegacy: varchar('execution_authority_legacy', { length: 16 })
    .$type<'grandfathered' | 'revoked'>(),
  // Outcome of the most recent dispatch-time authority check, written only on
  // change: 'ok' | 'approver_invalid' (quarantine suppressed) | 'lookup_failed'
  // (transient). NULL = not checked yet.
  executionAuthorityStatus: varchar('execution_authority_status', { length: 32 })
    .$type<'ok' | 'approver_invalid' | 'lookup_failed'>(),
  executionAuthorityStatusAt: timestamp('execution_authority_status_at', { withTimezone: true }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  configPolicyIdIdx: index('config_feature_links_policy_id_idx').on(table.configPolicyId),
  featureTypeIdx: index('config_feature_links_feature_type_idx').on(table.featureType),
  featurePolicyIdIdx: index('config_feature_links_feature_policy_id_idx')
    .on(table.featurePolicyId)
    .where(sql`${table.featurePolicyId} IS NOT NULL`),
  uniqueFeaturePerPolicy: uniqueIndex('config_feature_links_unique').on(table.configPolicyId, table.featureType),
}));

// A policy's own feature links PLUS its parent's links for feature types the
// policy has no link of its own (#5080). Created and owned by migration
// 2026-10-12-100000-config-policy-inheritance.sql with
// `WITH (security_invoker = true)`, hence `.existing()` — drizzle-kit must never
// manage it, because regenerating it without security_invoker would turn the
// view into a full RLS bypass.
//
// `id` is the UNDERLYING link id: an inherited row keeps the PARENT link's id so
// joins on config_policy_*_settings.feature_link_id keep working unchanged. The
// consequence — one link id maps to the parent AND each of its children — is why
// callers will have to carry the ASSIGNED policy id alongside the link id rather
// than reverse-mapping a link to "the" policy; W02 owns that change (spec:
// execution identity). `sourcePolicyId` names which policy authored the link.
//
// NOT YET WIRED IN. As of W01 nothing outside tests reads this view: every
// resolver, worker, and agent-config-delivery path still joins
// `configPolicyFeatureLinks` directly, so a parent's patch/maintenance/event-log
// settings do NOT reach devices under a child policy yet. W02 switches those
// readers over and adds the enforcing contract test
// (services/featureLinkReaders.contract.test.ts, which does not exist yet),
// after which feature-link CRUD and standalone-entity delete guards are the only
// readers that legitimately stay on the base table.
export const configPolicyEffectiveFeatureLinks = pgView('config_policy_effective_feature_links', {
  id: uuid('id').notNull(),
  configPolicyId: uuid('config_policy_id').notNull(),
  sourcePolicyId: uuid('source_policy_id').notNull(),
  featureType: configFeatureTypeEnum('feature_type').notNull(),
  featurePolicyId: uuid('feature_policy_id'),
  inlineSettings: jsonb('inline_settings'),
  createdAt: timestamp('created_at').notNull(),
  updatedAt: timestamp('updated_at').notNull(),
  inherited: boolean('inherited').notNull(),
}).existing();

export const configPolicyAssignments = pgTable('config_policy_assignments', {
  id: uuid('id').primaryKey().defaultRandom(),
  configPolicyId: uuid('config_policy_id').notNull().references(() => configurationPolicies.id, { onDelete: 'cascade' }),
  level: configAssignmentLevelEnum('level').notNull(),
  targetId: uuid('target_id').notNull(),
  priority: integer('priority').notNull().default(0),
  roleFilter: varchar('role_filter', { length: 30 }).array(),
  osFilter: varchar('os_filter', { length: 10 }).array(),
  assignedBy: uuid('assigned_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  configPolicyIdIdx: index('config_assignments_policy_id_idx').on(table.configPolicyId),
  levelTargetIdx: index('config_assignments_level_target_idx').on(table.level, table.targetId),
  uniqueAssignment: uniqueIndex('config_assignments_unique').on(table.configPolicyId, table.level, table.targetId),
}));

// ============================================
// Normalized Per-Feature Tables
// ============================================

// Multi-item: one row per alert rule within a feature link
export const configPolicyAlertRules = pgTable('config_policy_alert_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 200 }).notNull(),
  severity: alertSeverityEnum('severity').notNull(),
  conditions: jsonb('conditions').notNull(),
  cooldownMinutes: integer('cooldown_minutes').notNull().default(5),
  autoResolve: boolean('auto_resolve').notNull().default(false),
  autoResolveConditions: jsonb('auto_resolve_conditions'),
  titleTemplate: text('title_template').notNull().default('{{ruleName}} triggered on {{deviceName}}'),
  messageTemplate: text('message_template').notNull().default('{{ruleName}} condition met'),
  sortOrder: integer('sort_order').notNull().default(0),
  // Fleet Designer W03 (#5653): the designer's "why" for a rule it proposed;
  // NULL for hand-authored rules. Round-trips through inlineSettings.
  rationale: text('rationale'),
  // #5289 delivery parity: a config-policy alert rule could not say where it
  // notifies or which escalation policy applies, so its alerts fell back to org
  // defaults with no escalation at all while the standalone alert-rule path
  // honoured both. Nullable = "inherit", which is the pre-#5289 behaviour.
  escalationPolicyId: uuid('escalation_policy_id'),
  notificationChannelIds: jsonb('notification_channel_ids').$type<string[] | null>(),
  // W05c1 retirement (2026-10-23-120000-legacy-source-retirement-columns.sql):
  // Converted or operator-retired rows stay for history; readers filter
  // retired_at IS NULL. FK to monitor_definitions ON DELETE SET NULL in SQL.
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  retiredReason: text('retired_reason'),
  convertedToMonitorId: uuid('converted_to_monitor_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  featureLinkIdIdx: index('cpar_feature_link_id_idx').on(table.featureLinkId),
}));

// Multi-item: one row per automation within a feature link
export const configPolicyAutomations = pgTable('config_policy_automations', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  enabled: boolean('enabled').notNull().default(true),
  triggerType: varchar('trigger_type', { length: 50 }).notNull(),
  cronExpression: varchar('cron_expression', { length: 100 }),
  timezone: varchar('timezone', { length: 100 }),
  eventType: varchar('event_type', { length: 200 }),
  actions: jsonb('actions').notNull(),
  onFailure: automationOnFailureEnum('on_failure').notNull().default('stop'),
  sortOrder: integer('sort_order').notNull().default(0),
  // Stable item identity across saves (2027-02-17-100200): a save deletes and
  // re-inserts the live rows, copying each item's `itemKey` from the settings.
  itemKey: uuid('item_key').notNull().defaultRandom(),
  // Per-device quiet period across the item's triggers, 0 to 1440 minutes
  // (2027-02-17-121000). Stored now; applied by the worker from a later release.
  quietPeriodMinutes: integer('quiet_period_minutes').notNull().default(60),
  // W05c1 retirement (2026-10-23-120000-legacy-source-retirement-columns.sql):
  // Converted or operator-retired rows stay for history; readers filter
  // retired_at IS NULL. FK to monitor_definitions ON DELETE SET NULL in SQL.
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  retiredReason: text('retired_reason'),
  convertedToMonitorId: uuid('converted_to_monitor_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  featureLinkIdIdx: index('cpaut_feature_link_id_idx').on(table.featureLinkId),
  triggerTypeEnabledIdx: index('cpaut_trigger_type_enabled_idx').on(table.triggerType),
  // Target of config_policy_automation_triggers' composite foreign key.
  idFeatureLinkUq: uniqueIndex('config_policy_automations_id_feature_link_uq').on(table.id, table.featureLinkId),
  quietPeriodCheck: check('config_policy_automations_quiet_period_check', sql`${table.quietPeriodMinutes} BETWEEN 0 AND 1440`),
}));

// One row per trigger of a config-policy automation item (2027-02-17-121000,
// #13837). A policy save deletes and re-inserts the item's rows, and with them
// these; `triggerKey` is copied from the item settings, so it identifies the
// trigger across saves. `featureLinkId` is the item's own (composite FK), so
// RLS and the partner-export trigger read the link directly. An item with no
// rows here reads as its legacy single trigger
// (services/configPolicyAutomationTriggers.ts).
export const configPolicyAutomationTriggers = pgTable('config_policy_automation_triggers', {
  id: uuid('id').primaryKey().defaultRandom(),
  automationId: uuid('automation_id').notNull(),
  featureLinkId: uuid('feature_link_id').notNull(),
  triggerKey: uuid('trigger_key').notNull(),
  kind: varchar('kind', { length: 16 }).notNull().$type<'schedule' | 'event'>(),
  cronExpression: varchar('cron_expression', { length: 100 }),
  timezone: varchar('timezone', { length: 100 }),
  eventType: varchar('event_type', { length: 200 }),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  automationFk: foreignKey({
    name: 'config_policy_automation_triggers_automation_fk',
    columns: [table.automationId, table.featureLinkId],
    foreignColumns: [configPolicyAutomations.id, configPolicyAutomations.featureLinkId],
  }).onDelete('cascade'),
  keyUq: uniqueIndex('config_policy_automation_triggers_key_uq').on(table.automationId, table.triggerKey),
  kindEventIdx: index('config_policy_automation_triggers_kind_event_idx').on(table.kind, table.eventType),
  featureLinkIdx: index('config_policy_automation_triggers_feature_link_idx').on(table.featureLinkId),
  kindCheck: check('config_policy_automation_triggers_kind_check', sql`${table.kind} IN ('schedule', 'event')`),
}));

// Multi-item: one row per compliance rule within a feature link
export const configPolicyComplianceRules = pgTable('config_policy_compliance_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  rules: jsonb('rules').notNull(),
  enforcementLevel: policyEnforcementEnum('enforcement_level').notNull().default('monitor'),
  checkIntervalMinutes: integer('check_interval_minutes').notNull().default(60),
  remediationScriptId: uuid('remediation_script_id').references(() => scripts.id),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  featureLinkIdIdx: index('cpcr_feature_link_id_idx').on(table.featureLinkId),
}));

// Single-item: one row per feature link (patch settings)
export const configPolicyPatchSettings = pgTable('config_policy_patch_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  sources: text('sources').array().notNull().default(['os']),
  // auto_approve / auto_approve_severities dropped by
  // 2026-12-31-160000-drop-policy-patch-auto-approve.sql (#8188): the Update
  // Ring owns auto-approval.
  scheduleFrequency: varchar('schedule_frequency', { length: 20 }).notNull().default('weekly'),
  scheduleTime: varchar('schedule_time', { length: 10 }).notNull().default('02:00'),
  scheduleDayOfWeek: varchar('schedule_day_of_week', { length: 10 }).default('sun'),
  scheduleDayOfMonth: integer('schedule_day_of_month').default(1),
  rebootPolicy: varchar('reboot_policy', { length: 20 }).notNull().default('if_required'),
  // #3197: how long the logged-in user is warned before a patch-triggered
  // reboot fires. Replaces the hardcoded 5-minute delay that raced the
  // agent's own warning ladder and could reboot with zero notice.
  rebootDelayMinutes: integer('reboot_delay_minutes').notNull().default(15),
  // #3207: end-user reboot deferral budget. Off by default so the shipped
  // behaviour (warn-then-reboot, #3197) is unchanged until an admin opts in.
  rebootAllowDeferral: boolean('reboot_allow_deferral').notNull().default(false),
  rebootMaxDeferrals: integer('reboot_max_deferrals').notNull().default(3),
  rebootDeferralMinutes: integer('reboot_deferral_minutes').notNull().default(60),
  // #8030: optional replacement text for the end-user restart prompt. NULL
  // keeps the agent's built-in text. Plain text, validated by the shared
  // patchInlineSettingsSchema; `{{countdown}}` is substituted by the agent.
  rebootPromptTitle: varchar('reboot_prompt_title', { length: 100 }),
  rebootPromptBody: varchar('reboot_prompt_body', { length: 500 }),
  rebootPromptButton: varchar('reboot_prompt_button', { length: 40 }),
  // #12321: suspend BitLocker on the system drive just before every restart
  // Breeze sends to a supported Windows agent (services/restartBitLocker.ts).
  rebootSuspendBitLocker: boolean('reboot_suspend_bitlocker').notNull().default(false),
  // #1872: when true, the Windows agent suppresses the native Windows Update
  // automatic-install channel (NoAutoUpdate=1) so patches flow only through
  // Breeze. Breeze's own WUA-driven installs are unaffected.
  exclusiveWindowsUpdate: boolean('exclusive_windows_update').notNull().default(false),
  // #5128 W3: what a scheduled install does when the device is offline at
  // dispatch. 'queue' (default) persists the install_patches command with a
  // deliver_by of min(patch TTL, next occurrence) and lets the next heartbeat
  // claim it; 'skip' keeps the pre-#5128 behaviour of recording the device as
  // skipped. CHECK-constrained to those two values in the migration.
  offlineBehavior: varchar('offline_behavior', { length: 20 }).notNull().default('queue'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Single-item: one row per feature link (maintenance settings)
export const configPolicyMaintenanceSettings = pgTable('config_policy_maintenance_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  recurrence: varchar('recurrence', { length: 20 }).notNull().default('weekly'),
  durationHours: integer('duration_hours').notNull().default(2),
  timezone: varchar('timezone', { length: 100 }).notNull().default('UTC'),
  /** ISO-8601 datetime for 'once' recurrence (e.g. "2026-03-15T02:00:00"). Ignored for other recurrence types. */
  windowStart: varchar('window_start', { length: 30 }),
  // #9574: the weekday a 'weekly' window opens on and the day a 'monthly' one
  // opens on (clamped to the month's last day), in `timezone`. Defaults are
  // the days the evaluator pinned before these columns existed.
  dayOfWeek: varchar('day_of_week', { length: 3 }).notNull().default('sun'),
  dayOfMonth: integer('day_of_month').notNull().default(1),
  suppressAlerts: boolean('suppress_alerts').notNull().default(true),
  suppressPatching: boolean('suppress_patching').notNull().default(false),
  suppressAutomations: boolean('suppress_automations').notNull().default(false),
  suppressScripts: boolean('suppress_scripts').notNull().default(false),
  rebootIfPending: boolean('reboot_if_pending').notNull().default(false),
  notifyBeforeMinutes: integer('notify_before_minutes').default(15),
  notifyOnStart: boolean('notify_on_start').notNull().default(true),
  notifyOnEnd: boolean('notify_on_end').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  check(
    'config_policy_maintenance_settings_day_of_week_check',
    sql`${t.dayOfWeek} IN ('sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat')`,
  ),
  check('config_policy_maintenance_settings_day_of_month_check', sql`${t.dayOfMonth} BETWEEN 1 AND 31`),
]);

// Single-item: one row per feature link (event log settings)
export const configPolicyEventLogSettings = pgTable('config_policy_event_log_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  retentionDays: integer('retention_days').notNull().default(30),
  maxEventsPerCycle: integer('max_events_per_cycle').notNull().default(100),
  collectCategories: text('collect_categories').array().notNull().default(['security', 'hardware', 'application', 'system']),
  applicationProviders: text('application_providers').array().notNull().default(sql`'{}'::text[]`),
  minimumLevel: eventLogLevelEnum('minimum_level').notNull().default('info'),
  // 15m default (was 5m) — issue #2390. Shadowed in practice (writes always go
  // through eventLogInlineSettingsSchema, which supplies the value), but kept in
  // sync to avoid latent drift. Migration: 2026-07-12-event-log-interval-default.sql
  collectionIntervalMinutes: integer('collection_interval_minutes').notNull().default(15),
  rateLimitPerHour: integer('rate_limit_per_hour').notNull().default(12000),
  enableFullTextSearch: boolean('enable_full_text_search').notNull().default(true),
  enableCorrelation: boolean('enable_correlation').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  check('config_policy_event_log_settings_app_providers_max', sql`cardinality(${t.applicationProviders}) <= 20`),
]);

// Single-item: one row per feature link (inherited RAID/disk-health
// collection settings, #6856). Inline-only — no linked-policy variant.
export const configPolicyHardwareMonitoringSettings = pgTable('config_policy_hardware_monitoring_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(true),
  pollIntervalMinutes: integer('poll_interval_minutes').notNull().default(10),
  diskHealthIntervalMinutes: integer('disk_health_interval_minutes').notNull().default(60),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  check('config_policy_hardware_monitoring_poll_interval_chk', sql`${t.pollIntervalMinutes} BETWEEN 5 AND 60`),
  check('config_policy_hardware_monitoring_disk_interval_chk', sql`${t.diskHealthIntervalMinutes} BETWEEN 15 AND 1440`),
]);

// Single-item: one row per feature link (inherited W32Time management
// settings, #7455). Inline-only — no linked-policy variant.
export const configPolicyTimeSyncSettings = pgTable(
  'config_policy_time_sync_settings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    featureLinkId: uuid('feature_link_id')
      .notNull()
      .unique()
      .references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
    enforceNtp: boolean('enforce_ntp').notNull().default(false),
    ntpServers: text('ntp_servers').array().notNull().default([]),
    pollIntervalMinutes: integer('poll_interval_minutes').notNull().default(60),
    timezoneExpected: text('timezone_expected')
      .$type<'site' | 'pinned'>()
      .notNull()
      .default('site'),
    pinnedTimezone: text('pinned_timezone'),
    timezoneAutoFix: boolean('timezone_auto_fix').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    check(
      'config_policy_time_sync_servers_chk',
      sql`cardinality(${t.ntpServers}) <= 5`,
    ),
    check(
      'config_policy_time_sync_poll_chk',
      sql`${t.pollIntervalMinutes} BETWEEN 15 AND 1440`,
    ),
    check(
      'config_policy_time_sync_expected_chk',
      sql`${t.timezoneExpected} IN ('site', 'pinned')`,
    ),
    check(
      'config_policy_time_sync_pin_chk',
      sql`${t.timezoneExpected} = 'site' OR ${t.pinnedTimezone} IS NOT NULL`,
    ),
    check(
      'config_policy_time_sync_enforce_chk',
      sql`NOT ${t.enforceNtp} OR cardinality(${t.ntpServers}) >= 1`,
    ),
  ],
);

// Single-item: one row per feature link (workload inventory enumeration
// settings, #3834). Inline-only — no linked-policy variant. Detection is
// always on; these gate enumeration only.
export const configPolicyWorkloadInventorySettings = pgTable(
  'config_policy_workload_inventory_settings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    featureLinkId: uuid('feature_link_id')
      .notNull()
      .unique()
      .references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(false),
    dockerEnabled: boolean('docker_enabled').notNull().default(true),
    podmanEnabled: boolean('podman_enabled').notNull().default(true),
    hypervEnabled: boolean('hyperv_enabled').notNull().default(true),
    proxmoxEnabled: boolean('proxmox_enabled').notNull().default(true),
    intervalMinutes: integer('interval_minutes').notNull().default(60),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => [
    check(
      'config_policy_workload_inventory_interval_chk',
      sql`${t.intervalMinutes} BETWEEN 15 AND 1440`,
    ),
  ],
);

// Single-item: one row per feature link (sensitive data scan settings)
export const configPolicySensitiveDataSettings = pgTable('config_policy_sensitive_data_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  detectionClasses: text('detection_classes').array().notNull().default(['credential']),
  includePaths: text('include_paths').array().notNull().default([]),
  excludePaths: text('exclude_paths').array().notNull().default([]),
  fileTypes: text('file_types').array().notNull().default([]),
  maxFileSizeBytes: integer('max_file_size_bytes').notNull().default(104857600),
  workers: integer('workers').notNull().default(4),
  timeoutSeconds: integer('timeout_seconds').notNull().default(300),
  suppressPatternIds: text('suppress_pattern_ids').array().notNull().default([]),
  scheduleType: varchar('schedule_type', { length: 20 }).notNull().default('manual'),
  intervalMinutes: integer('interval_minutes'),
  cron: varchar('cron', { length: 120 }),
  timezone: varchar('timezone', { length: 64 }).notNull().default('UTC'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Single-item: one row per feature link (backup settings)
export const configPolicyBackupSettings = pgTable('config_policy_backup_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  // Dual-axis mirror of the parent policy's ownership (org XOR partner) so
  // RLS never needs an EXISTS join to the parent. Partner-wide policies
  // write partner_id with org_id NULL (2026-07-13-backup-profiles.sql).
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  schedule: jsonb('schedule').notNull().default({}),
  retention: jsonb('retention').notNull().default({}),
  paths: jsonb('paths').notNull().default([]),
  backupMode: backupModeEnum('backup_mode').notNull().default('file'),
  targets: jsonb('targets').notNull().default({}),
  // Backup-profiles model (2026-07-13-backup-profiles.sql). When
  // backup_profile_id is set, the profile's selections replace
  // backup_mode/paths/targets (which remain the legacy "custom selection"
  // path). destination_config_id points at the backup_configs destination;
  // NULL with a profile set means "resolve the device org's default
  // destination at job time" (required for partner-wide policies). Real FKs
  // live in the SQL migration — no drizzle .references() here because
  // schema/backup.ts already imports from this module and a reference back
  // would create an import cycle.
  backupProfileId: uuid('backup_profile_id'),
  destinationConfigId: uuid('destination_config_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ============================================
// Monitoring (Service & Process) Per-Feature Tables
// ============================================

export const monitoringWatchTypeEnum = pgEnum('monitoring_watch_type', ['service', 'process']);

// Single-item: one row per feature link (monitoring settings)
export const configPolicyMonitoringSettings = pgTable('config_policy_monitoring_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  checkIntervalSeconds: integer('check_interval_seconds').notNull().default(60),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Single-item: one row per feature link (remote access settings)
export const configPolicyRemoteAccessSettings = pgTable('config_policy_remote_access_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  featureLinkId: uuid('feature_link_id').notNull().unique().references(() => configPolicyFeatureLinks.id, { onDelete: 'cascade' }),
  sessionPromptMode: text('session_prompt_mode').notNull().default('notify'),
  consentUnavailableBehavior: text('consent_unavailable_behavior').notNull().default('block'),
  notifyOnSessionEnd: boolean('notify_on_session_end').notNull().default(true),
  showActiveIndicator: boolean('show_active_indicator').notNull().default(true),
  technicianIdentityLevel: text('technician_identity_level').notNull().default('name_email'),
  // #10190 W06 (OD-5 (c)): the person at the keyboard may end the session from
  // the on-screen indicator (with confirmation; audited remote.session.ended_by_user).
  allowUserEndSession: boolean('allow_user_end_session').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Multi-item: one row per watch within a monitoring settings row
export const configPolicyMonitoringWatches = pgTable('config_policy_monitoring_watches', {
  id: uuid('id').primaryKey().defaultRandom(),
  settingsId: uuid('settings_id').notNull().references(() => configPolicyMonitoringSettings.id, { onDelete: 'cascade' }),
  watchType: monitoringWatchTypeEnum('watch_type').notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  displayName: varchar('display_name', { length: 255 }),
  enabled: boolean('enabled').notNull().default(true),

  // Alert thresholds
  alertOnStop: boolean('alert_on_stop').notNull().default(true),
  alertAfterConsecutiveFailures: integer('alert_after_consecutive_failures').notNull().default(2),
  alertSeverity: alertSeverityEnum('alert_severity').notNull().default('high'),

  // Process-specific thresholds
  cpuThresholdPercent: real('cpu_threshold_percent'),
  memoryThresholdMb: real('memory_threshold_mb'),
  thresholdDurationSeconds: integer('threshold_duration_seconds').notNull().default(300),

  // Auto-remediation
  autoRestart: boolean('auto_restart').notNull().default(false),
  maxRestartAttempts: integer('max_restart_attempts').notNull().default(3),
  restartCooldownSeconds: integer('restart_cooldown_seconds').notNull().default(300),
  // Fleet Designer W03 (#5653): the designer's "why" for a watch it proposed.
  rationale: text('rationale'),

  sortOrder: integer('sort_order').notNull().default(0),
  // W05c1 retirement (2026-10-23-120000-legacy-source-retirement-columns.sql):
  // Converted or operator-retired rows stay for history; readers filter
  // retired_at IS NULL. FK to monitor_definitions ON DELETE SET NULL in SQL.
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  retiredReason: text('retired_reason'),
  convertedToMonitorId: uuid('converted_to_monitor_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  settingsIdIdx: index('cpmon_watches_settings_id_idx').on(table.settingsId),
}));
