/**
 * Canonical shape of the Security & Compliance Posture report's `summary`
 * snapshot. Single-sourced here because it crosses the API→web package boundary
 * AND is persisted (report_runs.result), so future web code renders old snapshots.
 *
 * The API generator builds the summary with `satisfies PostureSummary` so a
 * renamed/retyped field is a compile error at the producer; the web PDF renderer
 * imports this same type. Fields are optional because a persisted legacy/partial
 * snapshot must still render — the renderer guards every access defensively.
 *
 * Percentage fields are `number | null`: null means "not assessed" (rendered as
 * "N/A", never a misleading 0%). Each control with a *Unknown count surfaces how
 * many in-scope devices lacked the data for that control.
 */

export type PostureProductCategory =
  | 'antivirus'
  | 'edr'
  | 'mdr'
  | 'dns_filtering'
  | 'backup'
  | 'identity';

export type PostureProduct = {
  product: string;
  category: PostureProductCategory;
  active: boolean;
  lastSyncStatus?: string | null;
  /** Devices the product is installed on / inventoried across (union of evidence). */
  deviceCoverage?: number | null;
  /**
   * Devices where the product is actively protecting — for native AV this is the
   * count with real-time protection ON. Distinct from `deviceCoverage` so the
   * inventory doesn't imply a single RTP-on device protects the whole fleet
   * (issue #2517). Null when the product has no per-device evidence (integrations
   * whose `active` is a connection-health flag, not a per-device count).
   */
  activeDeviceCoverage?: number | null;
};

export type PostureControls = {
  /** Managed EDR coverage over ASSESSED devices (status row, agent row, or recent check-in). */
  edrCoveragePct?: number | null;
  /** In-scope devices Breeze has no endpoint evidence for (excluded from edrCoveragePct). */
  edrUnknownCount?: number;
  /** AV/real-time protection coverage over ASSESSED devices (same rule as edrCoveragePct). */
  anyAvCoveragePct?: number | null;
  /** In-scope devices Breeze has no endpoint evidence for (excluded from anyAvCoveragePct). */
  anyAvUnknownCount?: number;
  /**
   * Devices with protection evidence (#12044). Its presence marks a snapshot
   * whose `unprotectedCount` covers assessed devices only. Legacy snapshots
   * lack it: there `unprotectedCount` also folded in devices with no evidence,
   * so the renderer must not subtract `anyAvUnknownCount` from it again.
   */
  avAssessedCount?: number;
  unprotectedCount?: number;
  avDefinitionsCurrentPct?: number | null;
  encryptionPct?: number | null;
  /** In-scope devices whose encryption state was unknown or too stale to assess. */
  encryptionUnknownCount?: number;
  firewallPct?: number | null;
  /** In-scope devices whose firewall state was unknown or too stale to assess. */
  firewallUnknownCount?: number;
  patchCurrentPct?: number | null;
  patchUnknownCount?: number;
  passwordComplexityPct?: number | null;
  passwordUnknownCount?: number;
  localAdminExposurePct?: number | null;
  localAdminUnknownCount?: number;
  cisAvgPassRate?: number | null;
  cisIncluded?: boolean;
  cisAssessedCount?: number;
  /** Proves an identity provider is CONNECTED, not that MFA is enforced. */
  identityProviderConnected?: boolean;
  backupRequired?: boolean;
  backupConfigured?: boolean;
  backupEncrypted?: boolean | null;
  dnsFilteringActive?: boolean;
  dnsFilteringSyncStatus?: string | null;
};

export type PosturePrivilegedAccess = {
  /** On for every Windows device in scope; absent when there is none. Older snapshots: the organization's own setting. */
  uacInterceptionEnabled?: boolean;
  /** Windows devices in scope with UAC interception on, by their configuration policy. Absent on older snapshots. */
  uacInterceptionDevices?: number;
  /** Windows devices in scope. Absent on older snapshots. */
  uacInterceptionWindowsDevices?: number;
  activePamRules?: number;
  /** Length of the elevation-activity window in days (report config; default 30). */
  windowDays?: number;
  elevationsInWindow?: number;
  elevationsApproved?: number;
  elevationsDenied?: number;
  /** The real MFA-enforcement signal (authenticator_policies), distinct from identityProviderConnected. */
  mfaStepUpEnforced?: boolean;
};

export type PostureSummary = {
  org?: { id?: string; name?: string };
  generatedAt?: string;
  deviceCount?: number;
  /**
   * Managed devices of the org that the report's site filter left out, so the
   * in-scope count reconciles with the org's other reports. Set only for an
   * unrestricted (org-wide) caller: a site-restricted one is never told about
   * devices outside its sites. Absent on legacy snapshots.
   */
  excludedBySiteFilterCount?: number;
  controls?: PostureControls;
  privilegedAccess?: PosturePrivilegedAccess;
  securityProducts?: PostureProduct[];
  postureScore?: number | null;
};

/**
 * Header label for each column of the posture report's per-device rows
 * (`ReportResult.rows`), used where the rows are exported as a customer-facing
 * CSV (#9964). The keys are the row's keys: the API generator builds each row
 * with `satisfies Record<PostureDeviceRowKey, unknown>`, so adding, renaming or
 * dropping a column without updating this map is a compile error. Wording
 * follows the PDF device table, flattened: the PDF's "Patches" and
 * "Vulnerabilities" group headers become part of each count's label.
 */
export const POSTURE_DEVICE_ROW_CSV_LABELS = {
  hostname: 'Hostname',
  site: 'Site',
  os: 'OS',
  protection: 'Protection',
  protectionManaged: 'Managed protection',
  realTimeProtection: 'Real-time protection',
  avDefinitionsAgeDays: 'AV definitions age (days)',
  encryption: 'Encryption',
  firewall: 'Firewall',
  localAdmins: 'Local admins',
  patchAssessed: 'Patches assessed',
  pendingPatches: 'Pending patches',
  criticalPatches: 'Critical patches',
  openVulnCritical: 'Critical vulnerabilities',
  openVulnHigh: 'High vulnerabilities',
  cisPassRate: 'CIS pass rate (%)',
  lastSeenAt: 'Last seen',
  posture: 'Posture',
} as const;

export type PostureDeviceRowKey = keyof typeof POSTURE_DEVICE_ROW_CSV_LABELS;
