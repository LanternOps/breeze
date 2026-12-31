import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  jsonb,
  pgEnum,
  boolean,
  integer,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations, partners } from './orgs';
import { users } from './users';
import { devices } from './devices';
import type { SoftwarePolicyRule } from '@breeze/shared';

export const softwarePolicyModeEnum = pgEnum('software_policy_mode', [
  'allowlist',
  'blocklist',
  'audit',
]);

export type SoftwarePolicyRuleDefinition = SoftwarePolicyRule;

export type SoftwarePolicyExecutableRule = {
  name: string;
  sha256?: string;
  signer?: string;
  publisher?: string;
  pathGlob?: string;
};

export type SoftwarePolicyRulesDefinition = {
  software: SoftwarePolicyRuleDefinition[];
  /** On a blocklist: titles a person looked at and approved. */
  approved?: SoftwarePolicyRuleDefinition[];
  /** On an allowlist: titles that are denied, whatever else the list says. */
  denied?: SoftwarePolicyRuleDefinition[];
  allowUnknown?: boolean;
  executable?: SoftwarePolicyExecutableRule[];
};

export type SoftwarePolicyViolation = {
  /**
   * 'outdated' is planned but not yet emitted. `not_running` and
   * `service_unverified` come from the `service_running` compliance bridge
   * (#6958 PR E, services/softwarePolicyServiceRules.ts) and never drive
   * install or uninstall remediation.
   */
  type: 'unauthorized' | 'missing' | 'not_running' | 'service_unverified';
  software?: {
    name: string;
    version?: string | null;
    vendor?: string | null;
    /** Null: no catalog item. Absent: stored before findings named their rule. */
    catalogId?: string | null;
  };
  /**
   * The rule behind the finding. On an `unauthorized` one, the denial that made
   * it, with everything that decides what it matches; none for a title that a
   * strict allowlist does not name.
   */
  rule?: {
    name: string;
    /** The list that holds the denial. Absent on an audit finding, and on one stored before findings named their rule. */
    list?: 'software' | 'denied';
    vendor?: string;
    literalName?: boolean;
    since?: string;
    minVersion?: string;
    maxVersion?: string;
    reason?: string;
    /**
     * The catalog item the matched/unmatched rule points at (#5505 D9).
     * Load-bearing for desired-state install: a `missing` violation is the only
     * place the install path can learn WHAT to install, and rule names are not
     * unique within a policy, so re-deriving it by name is not an option.
     */
    catalogId?: string;
  };
  /** The observed service behind a `not_running` / `service_unverified` violation (#6958). */
  service?: {
    name: string;
    observedStatus: 'stopped' | 'not_found' | 'error' | null;
    observedAt: string | null;
  };
  severity: 'low' | 'medium' | 'high' | 'critical';
  detectedAt: string;
  /**
   * The latest start of a denial that covered this title and no longer makes
   * its finding. Kept so that taking a newer denial away does not shorten the
   * wait before an automatic uninstall. Absent when `rule.since` is as late.
   */
  waitsSince?: string;
};

export type SoftwarePolicyRemediationOptions = {
  autoUninstall?: boolean;
  /**
   * Desired-state install arming (#5505). Opt-in — absent or non-boolean means
   * NOT armed — and deliberately NOT sharing `autoUninstall`'s flag: a policy
   * armed to REMOVE unauthorised software is not thereby armed to INSTALL
   * anything. Both verbs still sit behind `enforceMode` and `mode !== 'audit'`.
   */
  autoInstall?: boolean;
  notifyUser?: boolean; // not yet implemented
  gracePeriod?: number; // hours; max 90 days
  cooldownMinutes?: number;
  maintenanceWindowOnly?: boolean; // not yet implemented
};

/** One title of a person's order, with the values of the finding they saw. Null: the finding has none. */
export type SoftwareRemediationTitle = {
  name: string;
  vendor: string | null;
  version: string | null;
};

export type RemediationError = {
  softwareName?: string;
  message: string;
};

// A software policy is owned by EITHER an org (orgId set, partnerId NULL — the
// original shape) OR a partner (partnerId set, orgId NULL — "partner-wide /
// all orgs" template, epic #2135 / #2126). Exactly one axis is set per row;
// the CHECK constraint `software_policies_one_owner_chk` (migration
// 2026-07-01) enforces it. Mirrors configuration_policies (#1724).
export const softwarePolicies = pgTable('software_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  mode: softwarePolicyModeEnum('mode').notNull(),
  rules: jsonb('rules').notNull().$type<SoftwarePolicyRulesDefinition>(),
  targetType: varchar('target_type', { length: 50 }),
  targetIds: jsonb('target_ids').$type<string[]>(),
  priority: integer('priority').notNull().default(50),
  isActive: boolean('is_active').notNull().default(true),
  enforceMode: boolean('enforce_mode').notNull().default(false),
  remediationOptions: jsonb('remediation_options').$type<SoftwarePolicyRemediationOptions>(),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  /**
   * Bumped on every PATCH (site-ceiling gate contract §3). Compliance/
   * remediation workers snapshot this at enqueue time and compare it against
   * the freshly-reloaded row's generation before acting, so a queued job
   * never enforces a policy shape that was edited after it was queued.
   */
  approvalGeneration: integer('approval_generation').notNull().default(1),
  /**
   * Set only on a policy GENERATED from a `security_agents` config-policy
   * feature link (#6960). Such a row is read-only to callers (the routes and AI
   * tools answer 409 and point at the config policy) and resolves through its
   * own dimension (`resolveDeviceIdsForSoftwarePolicy`). Only the generator
   * writes it; write schemas never accept it. ON DELETE CASCADE: removing the
   * link removes the generated policy (never an uninstall).
   *
   * The FK (-> the feature-link table's id, ON DELETE CASCADE) lives in the
   * SQL migration only: a drizzle .references() would import
   * ./configurationPolicies from here and close an import cycle through its
   * schema dependencies (same reason as config_policy_backup_settings).
   */
  managedByLinkId: uuid('managed_by_link_id'),
}, (table) => ({
  orgIdIdx: index('software_policies_org_id_idx').on(table.orgId),
  partnerIdIdx: index('software_policies_partner_id_idx').on(table.partnerId),
  targetTypeIdx: index('software_policies_target_type_idx').on(table.targetType),
  activePriorityIdx: index('software_policies_active_priority_idx').on(table.isActive, table.priority),
  managedByLinkIdx: index('software_policies_managed_by_link_idx')
    .on(table.managedByLinkId)
    .where(sql`${table.managedByLinkId} IS NOT NULL`),
}));

export const softwareComplianceStatus = pgTable('software_compliance_status', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  policyId: uuid('policy_id').notNull().references(() => softwarePolicies.id, { onDelete: 'cascade' }),
  status: varchar('status', { length: 20 }).notNull().default('compliant'),
  lastChecked: timestamp('last_checked').notNull(),
  violations: jsonb('violations').$type<SoftwarePolicyViolation[]>(),
  remediationStatus: varchar('remediation_status', { length: 20 }).default('none'),
  lastRemediationAttempt: timestamp('last_remediation_attempt'),
  remediationErrors: jsonb('remediation_errors').$type<RemediationError[]>(),
  // Feature #5505 W02 (contract D1): the SECOND remediation axis, for the
  // `missing`-violation install verb. Deliberately separate columns rather than
  // widening remediationStatus — two verbs sharing one status field would lie
  // (a successful install alongside a failed uninstall has no honest single
  // value), and separate columns leave every uninstall read/write untouched.
  // Types mirror remediationStatus/lastRemediationAttempt above exactly.
  // Allowed values are the TS union SoftwarePolicyInstallRemediationStatus in
  // services/softwarePolicyService.ts — there is no DB enum, matching how
  // remediation_status is already constrained.
  installRemediationStatus: varchar('install_remediation_status', { length: 20 }).default('none'),
  lastInstallRemediationAttempt: timestamp('last_install_remediation_attempt'),
  // CONSECUTIVE attempts, not lifetime: reset to 0 the moment this
  // (policy, device) has no `missing` violation left, incremented on every
  // queue. This is the install-loop guard from spec Risks §1 — grace and
  // cooldown bound the RATE of a mismatched-rule reinstall loop but never stop
  // it; this counter is what terminates it, at 'gave_up'.
  installRemediationAttempts: integer('install_remediation_attempts').notNull().default(0),
  // #14640 W1 (spec OD-7): the same CONSECUTIVE guard for the uninstall verb. The
  // remediation worker adds one per automatic dispatch, a verified manual retry
  // resets it, and the compliance pass resets it once no armed `unauthorized`
  // violation is left; at the limit the pass writes remediation_status 'gave_up'.
  uninstallRemediationAttempts: integer('uninstall_remediation_attempts').notNull().default(0),
  // #6958 PR E: the `service_running` names (OS-filtered, deduped, capped) the
  // compliance worker derived for this (policy, device) on its last pass. The
  // agent heartbeat unions them into the device's monitoring watches; restart
  // authority is re-derived from the live policy row at read time and is
  // never stored here. NULL = the policy derives no names for this device.
  serviceWatches: jsonb('service_watches').$type<Array<{ name: string }>>(),
  // #15435: when the policy last came into force on the device (NULL: since
  // before this column, not counted), and when it went out of force (NULL: it
  // is in force). The wait before an automatic uninstall runs from the first
  // (services/softwareRemovalWait.ts); a row with the second removes nothing.
  inForceSince: timestamp('in_force_since', { withTimezone: true }),
  outOfForceAt: timestamp('out_of_force_at', { withTimezone: true }),
}, (table) => ({
  deviceIdIdx: index('software_compliance_device_id_idx').on(table.deviceId),
  policyIdIdx: index('software_compliance_policy_id_idx').on(table.policyId),
  statusIdx: index('software_compliance_status_idx').on(table.status),
  devicePolicyUnique: uniqueIndex('software_compliance_device_policy_unique').on(table.deviceId, table.policyId),
}));

// Audit rows are dual-owned but NOT XOR (unlike the policy table): an event for
// a partner-wide policy acting on a device carries BOTH the device's org_id
// (so the org admin sees it) and the policy's partner_id (so the partner admin
// sees it). Policy-level events with no device carry whichever axis owns the
// policy. CHECK `software_policy_audit_owner_chk` requires at least one axis.
export const softwarePolicyAudit = pgTable('software_policy_audit', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  policyId: uuid('policy_id').references(() => softwarePolicies.id, { onDelete: 'set null' }),
  deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
  action: varchar('action', { length: 50 }).notNull(),
  actor: varchar('actor', { length: 50 }).notNull(),
  actorId: uuid('actor_id').references(() => users.id),
  details: jsonb('details'),
  timestamp: timestamp('timestamp').defaultNow().notNull(),
}, (table) => ({
  orgIdIdx: index('software_policy_audit_org_id_idx').on(table.orgId),
  partnerIdIdx: index('software_policy_audit_partner_id_idx').on(table.partnerId),
  policyIdIdx: index('software_policy_audit_policy_id_idx').on(table.policyId),
  deviceIdIdx: index('software_policy_audit_device_id_idx').on(table.deviceId),
  timestampIdx: index('software_policy_audit_timestamp_idx').on(table.timestamp),
}));

// #3553: durable single-use authorization for a MANUAL software-remediation.
// The MFA-gated remediate route creates one row per (policy, device) it
// schedules and puts the id in the job data; the worker consumes it atomically
// and refuses `trigger:'manual'` without a matching unconsumed, unexpired,
// ownership-coherent row (falls back to the arming gate — fail-closed). Dual-axis
// tenancy mirrors software_policy_audit. NOTE: org_id + device_id mean the
// generic device-move trigger rewrites org_id on a device org change; the
// worker's consume join re-checks CURRENT device/policy ownership, so a moved
// device's stale request no longer matches.
export const softwareRemediationRequests = pgTable('software_remediation_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  partnerId: uuid('partner_id').references(() => partners.id, { onDelete: 'cascade' }),
  policyId: uuid('policy_id').notNull().references(() => softwarePolicies.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  requestedByUserId: uuid('requested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  // #15436: the only titles the order may remove. An empty list removes nothing;
  // NULL is an order from before this column and covers every finding.
  titles: jsonb('titles').$type<SoftwareRemediationTitle[]>(),
}, (table) => ({
  orgIdIdx: index('software_remediation_requests_org_id_idx').on(table.orgId),
  partnerIdIdx: index('software_remediation_requests_partner_id_idx').on(table.partnerId),
  policyIdIdx: index('software_remediation_requests_policy_id_idx').on(table.policyId),
  deviceIdIdx: index('software_remediation_requests_device_id_idx').on(table.deviceId),
  // Partial index, mirroring the migration so this schema describes what the
  // database actually has. It serves the CONSUME path, which looks a row up by
  // id while filtering `consumed_at IS NULL AND expires_at > now()`.
  // Deliberately NOT claimed for the retention sweep: that scans by expires_at
  // across consumed and unconsumed rows alike, so this partial index cannot
  // cover it.
  expiryIdx: index('software_remediation_requests_expiry_idx')
    .on(table.expiresAt)
    .where(sql`consumed_at IS NULL`),
}));
