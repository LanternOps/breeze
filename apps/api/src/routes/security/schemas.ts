import { z } from 'zod';
import { securityScanPathSchema } from '@breeze/shared';
import type { SecurityPostureItem } from '../../services/securityPosture';

export const providerCatalog = {
  windows_defender: { id: 'windows_defender', name: 'Microsoft Defender', vendor: 'Microsoft' },
  bitdefender: { id: 'bitdefender', name: 'Bitdefender', vendor: 'Bitdefender' },
  sophos: { id: 'sophos', name: 'Sophos', vendor: 'Sophos' },
  sentinelone: { id: 'sentinelone', name: 'SentinelOne Singularity', vendor: 'SentinelOne' },
  crowdstrike: { id: 'crowdstrike', name: 'CrowdStrike Falcon', vendor: 'CrowdStrike' },
  malwarebytes: { id: 'malwarebytes', name: 'Malwarebytes', vendor: 'Malwarebytes' },
  eset: { id: 'eset', name: 'ESET', vendor: 'ESET' },
  kaspersky: { id: 'kaspersky', name: 'Kaspersky', vendor: 'Kaspersky' },
  elastic_defend: { id: 'elastic_defend', name: 'Elastic Defend', vendor: 'Elastic' },
  emsisoft: { id: 'emsisoft', name: 'Emsisoft', vendor: 'Emsisoft' },
  webroot: { id: 'webroot', name: 'Webroot SecureAnywhere', vendor: 'OpenText' },
  withsecure: { id: 'withsecure', name: 'WithSecure Elements', vendor: 'WithSecure' },
  // Rebranded from CylancePROTECT; the old name stays so either search finds it (#9178).
  cylance: { id: 'cylance', name: 'Aurora Endpoint Defense (CylancePROTECT)', vendor: 'Arctic Wolf' },
  trend_micro: { id: 'trend_micro', name: 'Trend Micro', vendor: 'Trend Micro' },
  other: { id: 'other', name: 'Other', vendor: 'Other' },
  // Failed / not-collected provider (#8538). The web client localizes this
  // bucket by id; `name` is the English fallback.
  unknown: { id: 'unknown', name: 'Unknown', vendor: 'Unknown' },
  // Breeze's own IOC scanner (#6263 W02).
  breeze: { id: 'breeze', name: 'Breeze IOC scan', vendor: 'Breeze' }
} as const;

export type ProviderKey = keyof typeof providerCatalog;
export type SecurityState = 'protected' | 'at_risk' | 'unprotected' | 'offline';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
/** `restored`: the file was put back on the device, and may run. */
export const THREAT_STATUSES = ['active', 'quarantined', 'removed', 'restored'] as const;
export type ThreatStatus = (typeof THREAT_STATUSES)[number];

export type StatusRow = {
  deviceId: string;
  orgId: string;
  deviceName: string;
  /** `devices.display_name`; null when none is set. The web cell falls back to `deviceName`. */
  deviceDisplayName: string | null;
  os: 'windows' | 'macos' | 'linux';
  deviceState: 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';
  provider: ProviderKey;
  providerVersion: string | null;
  definitionsVersion: string | null;
  definitionsDate: Date | null;
  // null = unknown: the agent's collector failed (#8043) or the device has no
  // security_status row yet. Never coerce to false — that reads as "off" (#8252).
  realTimeProtection: boolean | null;
  threatCount: number;
  firewallEnabled: boolean | null;
  encryptionStatus: string;
  encryptionDetails: unknown;
  localAdminSummary: unknown;
  passwordPolicySummary: unknown;
  gatekeeperEnabled: boolean | null;
  lastScan: Date | null;
  lastScanType: string | null;
  // Whether the device has a security_status row at all (#13852). Not part of
  // any response: summaries use it to leave a device with no report out.
  hasStatusRow: boolean;
};

export type ThreatRow = {
  id: string;
  deviceId: string;
  orgId: string;
  deviceName: string;
  /** `devices.display_name`; null when none is set. The web cell falls back to `deviceName`. */
  deviceDisplayName: string | null;
  provider: ProviderKey;
  threatName: string;
  threatType: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: ThreatStatus;
  filePath: string;
  detectedAt: Date;
  resolvedAt: Date | null;
};

export type PostureFactorKey = keyof SecurityPostureItem['factors'];

export type PolicyCheckResponse = {
  rule: string;
  key: string;
  /** The check passed. `false` for a failure and for a setting nobody read: `result` tells them apart. */
  pass: boolean;
  result: 'pass' | 'fail' | 'unknown';
  current?: string;
  required?: string;
};

export type ParsedPasswordPolicy = {
  checks: PolicyCheckResponse[];
  /** Every check passed. */
  compliant: boolean;
  /** `non_compliant` only for a measured failure; `unknown` when none failed but some were not read. */
  compliance: 'compliant' | 'non_compliant' | 'unknown';
};

export type ParsedAdminAccount = {
  username: string;
  isBuiltIn: boolean;
  enabled: boolean;
  lastLogin: string;
  passwordAgeDays: number;
  issues: Array<'default_account' | 'weak_password' | 'stale_account'>;
};

export type ParsedAdminSummary = {
  /** The device sent an account list or a count. Without one, the zeros below are not a reading. */
  reported: boolean;
  accounts: ParsedAdminAccount[];
  totalAdmins: number;
  localAccounts: number;
  issueTypes: Array<'default_account' | 'weak_password' | 'stale_account'>;
  issueCounts: {
    defaultAccounts: number;
    weakPasswords: number;
    staleAccounts: number;
  };
};

export type Be9Recommendation = {
  id: string;
  title: string;
  description: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  impact: 'high' | 'medium' | 'low';
  effort: 'low' | 'medium' | 'high';
  /** Devices on which the problem was measured. */
  affectedDevices: number;
  /** Devices without the reading this category needs: neither affected nor clean. */
  noDataDevices: number;
  steps: string[];
};

export const postureComponentModel: Array<{ category: PostureFactorKey; label: string; weight: number }> = [
  { category: 'patch_compliance', label: 'Patch Compliance', weight: 25 },
  { category: 'encryption', label: 'Disk Encryption', weight: 15 },
  { category: 'av_health', label: 'AV Health', weight: 15 },
  { category: 'firewall', label: 'Firewall Status', weight: 10 },
  { category: 'open_ports', label: 'Open Ports Exposure', weight: 10 },
  { category: 'password_policy', label: 'Password Policy', weight: 10 },
  { category: 'os_currency', label: 'OS Currency', weight: 10 },
  { category: 'admin_exposure', label: 'Admin Exposure', weight: 5 }
];

export const priorityRank: Record<'critical' | 'high' | 'medium' | 'low', number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
};

export const listStatusQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  providerId: z.string().optional(),
  status: z.enum(['protected', 'at_risk', 'unprotected', 'offline']).optional(),
  riskLevel: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  orgId: z.string().guid().optional(),
  search: z.string().optional()
});

export const listThreatsQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  status: z.enum(THREAT_STATUSES).optional(),
  category: z.enum(['trojan', 'pup', 'malware', 'ransomware', 'spyware']).optional(),
  providerId: z.string().optional(),
  orgId: z.string().guid().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  search: z.string().optional()
});

/** Said alike by the form (`securitySecurityScanManager.pathNeeded`), this schema and `startDeviceScan`. */
export const CUSTOM_SCAN_PATH_MESSAGE = 'A custom scan needs a file or folder. Enter the file or folder to scan.';

/** Whether a custom scan names neither a file nor a folder: the agent would only refuse it later. */
export const lacksScanPath = (scan: { scanType: string; paths?: readonly string[] }): boolean =>
  scan.scanType === 'custom' && !scan.paths?.some((path) => path.trim() !== '');

export const scanRequestSchema = z.object({
  scanType: z.enum(['quick', 'full', 'custom']),
  // One path element definition, shared with IOC sweeps (#6263 W05): non-empty, ≤ 1024 chars.
  paths: z.array(securityScanPathSchema).optional()
}).refine((scan) => !lacksScanPath(scan), { message: CUSTOM_SCAN_PATH_MESSAGE });

const scanStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled', 'expired']);

export const listScansQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  // 'timed_out' (#6263 W01): a scan that hit its policy deadline. Threats found
  // before the deadline are still ingested, so it is an outcome, not a failure.
  // 'cancelled' / 'expired' (#6263 W05): sweep scans cancelled with their sweep,
  // or never delivered before the sweep expired.
  status: scanStatusSchema.optional(),
  scanType: z.enum(['quick', 'full', 'custom']).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional()
});

export const listFleetScansQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  // 'active' = queued or running; 'ended' = every other status.
  state: z.enum(['active', 'ended']).optional(),
  status: scanStatusSchema.optional(),
  /** The scans of one sweep. */
  sweepId: z.string().guid().optional(),
  deviceId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  // The moment the first page was read (its `asOf`): later pages show the list of that moment.
  asOf: z.string().datetime().optional()
});

export const listPoliciesQuerySchema = z.object({
  providerId: z.string().optional(),
  scanSchedule: z.enum(['daily', 'weekly', 'monthly', 'manual']).optional(),
  search: z.string().optional()
});

export const createPolicySchema = z.object({
  name: z.string().min(1).max(255),
  // Ownership axis (#2127, mirrors software/config policies). 'organization'
  // (default) = classic org-scoped policy. 'partner' = partner-wide / all-orgs
  // template; the server derives the partner from the caller's own token — a
  // client-supplied partner id is NEVER trusted. Create-only: ownership is
  // immutable, so updatePolicySchema omits it (which also keeps it out of the
  // settings JSONB the PUT handler spreads the payload into).
  ownerScope: z.enum(['organization', 'partner']).optional(),
  description: z.string().optional(),
  providerId: z.string().optional(),
  scanSchedule: z.enum(['daily', 'weekly', 'monthly', 'manual']).default('weekly'),
  realTimeProtection: z.boolean().default(true),
  autoQuarantine: z.boolean().default(true),
  severityThreshold: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  exclusions: z.array(z.string().min(1)).optional().default([])
});

// PATCH body. v4's .partial() applies child .default()s on absent keys (unlike
// v3), which would silently reset protection settings (realTimeProtection,
// autoQuarantine, …) whenever a client patches an unrelated field. Strip the
// create-time defaults from the defaulted fields so omitted keys stay absent.
// ownerScope is omitted: ownership is create-only (see createPolicySchema).
export const updatePolicySchema = createPolicySchema.omit({ ownerScope: true }).partial().extend({
  scanSchedule: createPolicySchema.shape.scanSchedule.removeDefault().optional(),
  realTimeProtection: createPolicySchema.shape.realTimeProtection.removeDefault().optional(),
  autoQuarantine: createPolicySchema.shape.autoQuarantine.removeDefault().optional(),
  severityThreshold: createPolicySchema.shape.severityThreshold.removeDefault().optional(),
  exclusions: createPolicySchema.shape.exclusions.removeDefault().optional(),
});

export const dashboardQuerySchema = z.object({
  orgId: z.string().guid().optional()
});

export const deviceIdParamSchema = z.object({
  deviceId: z.string().guid()
});

export const recoveryKeyRevealParamSchema = z.object({
  deviceId: z.string().guid(),
  keyId: z.string().guid()
});

export const rotateRecoveryKeySchema = z.object({
  volumeMount: z.string().regex(/^[A-Za-z]:$/).optional(),
  username: z.string().min(1).max(255).optional(),
  password: z.string().min(1).max(1024).optional(),
  currentRecoveryKey: z.string().min(8).max(128).optional()
});

export const threatIdParamSchema = z.object({
  id: z.string().guid()
});

export const policyIdParamSchema = z.object({
  id: z.string().guid()
});

export const recommendationActionSchema = z.object({
  id: z.string()
});

// Selected org for complete/dismiss — required in practice for multi-org
// partner users, whose auth.orgId is null (#8086).
export const recommendationActionQuerySchema = z.object({
  orgId: z.string().guid().optional()
});

export const trendsQuerySchema = z.object({
  period: z.enum(['7d', '30d', '90d']).optional().default('30d'),
  orgId: z.string().guid().optional()
});

export const postureQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  minScore: z.string().optional(),
  maxScore: z.string().optional(),
  riskLevel: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  search: z.string().optional()
});

export const firewallQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['enabled', 'disabled']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  search: z.string().optional(),
  // Optional org narrowing — partner-scope callers can pass orgId to narrow
  // an otherwise-cross-org view to a single org. listStatusRows() already
  // supports this; the schema previously stripped it before the handler
  // could read it, so the matrix saw 201 always regardless of orgId.
  orgId: z.string().guid().optional()
});

export const encryptionQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['encrypted', 'partial', 'unencrypted', 'unknown', 'not_reported']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  search: z.string().optional(),
  orgId: z.string().guid().optional(),
  escrow: z.enum(['escrowed', 'missing']).optional()
});

export const passwordPolicyQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  compliance: z.enum(['compliant', 'non_compliant', 'unknown', 'not_reported']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  search: z.string().optional(),
  orgId: z.string().guid().optional()
});

export const adminAuditQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  // 'any_issue': the devices that `summary.devicesWithIssues` counts.
  issue: z.enum(['any_issue', 'default_account', 'weak_password', 'stale_account', 'no_issues', 'not_reported']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  search: z.string().optional(),
  orgId: z.string().guid().optional()
});

export const recommendationsQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  category: z.string().optional(),
  status: z.enum(['open', 'dismissed', 'completed']).optional(),
  orgId: z.string().guid().optional()
});
