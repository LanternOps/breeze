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
  index,
  uniqueIndex,
  check
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { devices } from './devices';
import { users } from './users';
import { organizations, partners } from './orgs';

export const securityProviderEnum = pgEnum('security_provider', [
  'windows_defender',
  'bitdefender',
  'sophos',
  'sentinelone',
  'crowdstrike',
  'malwarebytes',
  'eset',
  'kaspersky',
  'elastic_defend',
  'emsisoft',
  'webroot',
  'withsecure',
  // CylancePROTECT / Aurora Endpoint Defense (#9178).
  'cylance',
  // Trend Micro Apex One / Worry-Free / Vision One (#8171).
  'trend_micro',
  'other',
  // Failed collection / not collected (#8538) — distinct from 'other', which
  // is a real attribution for an unmapped product.
  'unknown',
  // Breeze's own IOC scanner (#6263 W02) — attribution for security_scan
  // threats, never an AV product reported via status ingest.
  'breeze'
]);

export const threatSeverityEnum = pgEnum('threat_severity', [
  'low',
  'medium',
  'high',
  'critical'
]);

export const threatStatusEnum = pgEnum('threat_status', [
  'detected',
  'quarantined',
  'removed',
  'allowed',
  'failed'
]);

export const securityRiskLevelEnum = pgEnum('security_risk_level', [
  'low',
  'medium',
  'high',
  'critical'
]);

export const securityStatus = pgTable('security_status', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  provider: securityProviderEnum('provider').notNull(),
  providerVersion: varchar('provider_version', { length: 50 }),
  definitionsVersion: varchar('definitions_version', { length: 100 }),
  definitionsDate: timestamp('definitions_date'),
  realTimeProtection: boolean('real_time_protection'),
  /** The first report of "off" with none since that said otherwise (#14505). NULL while on or unknown. */
  realTimeProtectionOffSince: timestamp('real_time_protection_off_since', { withTimezone: true }),
  lastScan: timestamp('last_scan'),
  lastScanType: varchar('last_scan_type', { length: 50 }),
  threatCount: integer('threat_count').notNull().default(0),
  firewallEnabled: boolean('firewall_enabled'),
  encryptionStatus: varchar('encryption_status', { length: 50 }),
  encryptionDetails: jsonb('encryption_details'),
  localAdminSummary: jsonb('local_admin_summary'),
  passwordPolicySummary: jsonb('password_policy_summary'),
  // Per-product AV array as reported by the agent (Windows Security Center
  // enumeration on Windows). `real_time_protection` above is a single derived
  // boolean; this is the evidence behind it. See #3641.
  avProducts: jsonb('av_products'),
  gatekeeperEnabled: boolean('gatekeeper_enabled'),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  deviceUnique: uniqueIndex('security_status_device_id_unique').on(table.deviceId),
  providerIdx: index('security_status_provider_idx').on(table.provider)
}));

export const securityThreats = pgTable('security_threats', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  provider: securityProviderEnum('provider').notNull(),
  threatName: varchar('threat_name', { length: 200 }).notNull(),
  threatType: varchar('threat_type', { length: 100 }),
  severity: threatSeverityEnum('severity').notNull(),
  status: threatStatusEnum('status').notNull(),
  filePath: text('file_path'),
  processName: varchar('process_name', { length: 200 }),
  detectedAt: timestamp('detected_at').notNull(),
  resolvedAt: timestamp('resolved_at'),
  resolvedBy: varchar('resolved_by', { length: 100 }),
  details: jsonb('details')
}, (table) => ({
  deviceDetectedIdx: index('security_threats_device_detected_idx').on(table.deviceId, table.detectedAt),
  statusIdx: index('security_threats_status_idx').on(table.status),
  deviceStatusDetectedIdx: index('security_threats_device_status_detected_idx').on(table.deviceId, table.status, table.detectedAt),
  orgDetectedAtIdx: index('security_threats_org_detected_at_idx')
    .on(table.orgId, table.detectedAt),
  orgResolvedAtIdx: index('security_threats_org_resolved_at_idx')
    .on(table.orgId, table.resolvedAt)
    .where(sql`${table.resolvedAt} IS NOT NULL`)
}));

// #6263 W05 — IOC sweeps. One row per org touched by a sweep request (rows of
// one request share groupId); children are security_scans rows with sweepId.
// Shape 1 (org_id NOT NULL), RLS in 2027-01-04-140000-security-scan-sweeps.sql.
// An execution record, not config: Partner-Wide First does not apply.
export const securityScanSweeps = pgTable('security_scan_sweeps', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  groupId: uuid('group_id').notNull(),
  dedupeKey: varchar('dedupe_key', { length: 64 }).notNull(),
  ruleSetIds: uuid('rule_set_ids').array().notNull(),
  ruleSetPins: jsonb('rule_set_pins').notNull(),
  scanType: varchar('scan_type', { length: 16 }).notNull(),
  paths: text('paths').array(),
  scope: jsonb('scope').notNull(),
  state: varchar('state', { length: 16 }).notNull().default('active'),
  targetedCount: integer('targeted_count').notNull(),
  skipped: jsonb('skipped').notNull().default({}),
  origin: varchar('origin', { length: 16 }).notNull(),
  aiOrigin: jsonb('ai_origin'),
  intentId: uuid('intent_id'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' })
}, (table) => ({
  orgCreatedIdx: index('security_scan_sweeps_org_created_idx').on(table.orgId, table.createdAt.desc()),
  groupIdx: index('security_scan_sweeps_group_idx').on(table.groupId),
  activeExpiresIdx: index('security_scan_sweeps_active_expires_idx')
    .on(table.expiresAt)
    .where(sql`${table.state} = 'active'`),
  activeDedupeIdx: index('security_scan_sweeps_active_dedupe_idx')
    .on(table.orgId, table.dedupeKey)
    .where(sql`${table.state} = 'active'`),
  stateChk: check('security_scan_sweeps_state_chk', sql`${table.state} IN ('active', 'completed', 'cancelled', 'expired')`),
  scanTypeChk: check('security_scan_sweeps_scan_type_chk', sql`${table.scanType} IN ('quick', 'full', 'custom')`),
  ruleSetsChk: check('security_scan_sweeps_rule_sets_chk', sql`cardinality(${table.ruleSetIds}) BETWEEN 1 AND 20`),
  pathsChk: check(
    'security_scan_sweeps_paths_chk',
    sql`(${table.scanType} = 'custom') = (${table.paths} IS NOT NULL AND cardinality(${table.paths}) BETWEEN 1 AND 20)`
  ),
  originChk: check('security_scan_sweeps_origin_chk', sql`${table.origin} IN ('web', 'api', 'ai_chat', 'mcp')`)
}));

export const securityScans = pgTable('security_scans', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  scanType: varchar('scan_type', { length: 50 }).notNull(),
  status: varchar('status', { length: 20 }).notNull(),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  itemsScanned: integer('items_scanned'),
  threatsFound: integer('threats_found'),
  duration: integer('duration'),
  initiatedBy: uuid('initiated_by').references(() => users.id),
  // Set when the governing policy asked for auto-quarantine but its stored
  // authority did not resolve, so the scan was dispatched detect-only
  // (services/securityScanQuarantineAuthority.ts). NULL = not suppressed.
  autoQuarantineSuppressedReason: varchar('auto_quarantine_suppressed_reason', { length: 64 }),
  // #6263 W03 — explicit scan outcome. 'yara' when rule-set refs were sent,
  // 'legacy' otherwise (the agent's C3 report overwrites it); NULL on rows
  // written before W03. ruleSetErrors: [{ id, version?, code, detail? }] from
  // the dispatch-time resolver/version gate plus the agent's C3 report.
  engine: varchar('engine', { length: 16 }),
  ruleSetErrors: jsonb('rule_set_errors'),
  // #6263 W05 — the sweep this scan belongs to (NULL for scheduled/manual
  // scans). Plain FK: the device-org move detaches before it restamps.
  sweepId: uuid('sweep_id').references(() => securityScanSweeps.id, { onDelete: 'set null' }),
  // [{ id, version, sha256 }] actually sent; the agent fetch route authorizes
  // exactly these refs for a running scan.
  dispatchedRuleSets: jsonb('dispatched_rule_sets'),
  // device_commands.id of the dispatch; no FK. Finalize looks commands up by
  // this id, never by payload (payloads are erased on terminalization).
  commandId: uuid('command_id'),
  // #10057 gap 2 — a caller-initiated "Scan now" waits for the dispatch claim
  // (jobs/securityScanClaim.ts) like every other origin, so what its direct
  // dispatch used to carry in memory lives on the row until the claim:
  //   paths: custom-scan targets (NULL unless scan_type = 'custom');
  //   aiOrigin: the AI caller, re-checked against the remote-tools policy at
  //     dispatch and carried onto the command;
  //   callerMfaSatisfied: NULL = no caller (scheduled / sweep), so the
  //     policy's STORED quarantine authority applies; true/false = a Scan now
  //     running under the caller's authority, with or without MFA;
  //   queueExpiresAt: an undispatched queued row past this is expired (by the
  //     claim, and by the pump's orphan finalizer).
  paths: text('paths').array(),
  aiOrigin: jsonb('ai_origin'),
  callerMfaSatisfied: boolean('caller_mfa_satisfied'),
  queueExpiresAt: timestamp('queue_expires_at')
}, (table) => ({
  deviceStartedIdx: index('security_scans_device_started_idx').on(table.deviceId, table.startedAt),
  queueExpiryIdx: index('security_scans_queue_expiry_idx')
    .on(table.queueExpiresAt)
    .where(sql`${table.status} = 'queued' AND ${table.queueExpiresAt} IS NOT NULL`),
  statusIdx: index('security_scans_status_idx').on(table.status),
  sweepStatusIdx: index('security_scans_sweep_status_idx')
    .on(table.sweepId, table.status)
    .where(sql`${table.sweepId} IS NOT NULL`)
}));

// A security policy is owned by EITHER an org (orgId set, partnerId NULL — the
// original shape) OR a partner (partnerId set, orgId NULL — "partner-wide /
// all orgs" template, epic #2135 / #2127). Exactly one axis is set per row;
// the CHECK constraint `security_policies_one_owner_chk` (migration
// 2026-07-01) enforces it. Mirrors software_policies (#2126).
export const securityPolicies = pgTable('security_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  name: varchar('name', { length: 255 }).notNull(),
  settings: jsonb('settings').notNull().default({}),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (table) => ({
  orgIdx: index('security_policies_org_id_idx').on(table.orgId),
  partnerIdx: index('security_policies_partner_id_idx').on(table.partnerId)
}));

export const securityPostureSnapshots = pgTable('security_posture_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  capturedAt: timestamp('captured_at').defaultNow().notNull(),
  overallScore: integer('overall_score').notNull(),
  riskLevel: securityRiskLevelEnum('risk_level').notNull(),
  patchComplianceScore: integer('patch_compliance_score').notNull(),
  encryptionScore: integer('encryption_score').notNull(),
  avHealthScore: integer('av_health_score').notNull(),
  firewallScore: integer('firewall_score').notNull(),
  openPortsScore: integer('open_ports_score').notNull(),
  passwordPolicyScore: integer('password_policy_score').notNull(),
  osCurrencyScore: integer('os_currency_score').notNull(),
  adminExposureScore: integer('admin_exposure_score').notNull(),
  factorDetails: jsonb('factor_details').notNull().default({}),
  recommendations: jsonb('recommendations').notNull().default([])
}, (table) => ({
  orgCapturedIdx: index('security_posture_snapshots_org_captured_idx').on(table.orgId, table.capturedAt),
  deviceCapturedIdx: index('security_posture_snapshots_device_captured_idx').on(table.deviceId, table.capturedAt),
  orgScoreIdx: index('security_posture_snapshots_org_score_idx').on(table.orgId, table.overallScore),
  orgDeviceCapturedIdx: index('security_posture_snapshots_org_device_captured_idx').on(table.orgId, table.deviceId, table.capturedAt)
}));

export const securityPostureOrgSnapshots = pgTable('security_posture_org_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  capturedAt: timestamp('captured_at').defaultNow().notNull(),
  overallScore: integer('overall_score').notNull(),
  devicesAudited: integer('devices_audited').notNull().default(0),
  lowRiskDevices: integer('low_risk_devices').notNull().default(0),
  mediumRiskDevices: integer('medium_risk_devices').notNull().default(0),
  highRiskDevices: integer('high_risk_devices').notNull().default(0),
  criticalRiskDevices: integer('critical_risk_devices').notNull().default(0),
  patchComplianceScore: integer('patch_compliance_score').notNull(),
  encryptionScore: integer('encryption_score').notNull(),
  avHealthScore: integer('av_health_score').notNull(),
  firewallScore: integer('firewall_score').notNull(),
  openPortsScore: integer('open_ports_score').notNull(),
  passwordPolicyScore: integer('password_policy_score').notNull(),
  osCurrencyScore: integer('os_currency_score').notNull(),
  adminExposureScore: integer('admin_exposure_score').notNull(),
  topIssues: jsonb('top_issues').notNull().default([]),
  summary: jsonb('summary').notNull().default({})
}, (table) => ({
  orgCapturedIdx: index('security_posture_org_snapshots_org_captured_idx').on(table.orgId, table.capturedAt),
  orgScoreIdx: index('security_posture_org_snapshots_org_score_idx').on(table.orgId, table.overallScore)
}));
