// Response shapes the dashboard consumes. These mirror the API responses
// (see the route files referenced on each type) — narrow to the fields the
// dashboard actually renders.

import type { AlertSubjectFields } from '../alerts/AlertSubjectChip';
import type { AuditCorrectionFields } from '../audit/AuditCorrectionMark';
import type { AuditActionResult } from '../audit/AuditLogDetail';

/** GET /devices/stats — apps/api/src/routes/devices/stats.ts */
export interface DeviceStats {
  total: number;
  online: number;
  offline: number;
  byStatus: Record<string, number>;
  migrationRequiredCount: number;
  /** Online devices with a sustained (>= 30 min) log-shipping failure (#8611). */
  logShippingFailingCount: number;
}

/** GET /alerts/summary — apps/api/src/routes/alerts/alerts.ts */
export interface AlertsSummary {
  /** Active alerts only. The dashboard counts `openBySeverity`. */
  bySeverity: { critical: number; high: number; medium: number; low: number; info: number };
  /** Active and acknowledged alerts. */
  openBySeverity: { critical: number; high: number; medium: number; low: number; info: number };
  byStatus: { active: number; acknowledged: number; resolved: number; suppressed: number; dismissed: number };
  total: number;
}

/** GET /alerts (list rows) — apps/api/src/routes/alerts/alerts.ts */
export interface AlertRow extends AlertSubjectFields {
  id: string;
  title: string | null;
  message?: string | null;
  severity: string;
  status: string;
  deviceHostname?: string | null;
  /** Mirrored from the list row (apps/api/src/routes/alerts/alerts.ts); absent on older payloads. */
  orgId?: string | null;
  orgName?: string | null;
  createdAt: string;
  triggeredAt?: string | null;
}

/** The newest open alerts, and how many there are in all (`pagination.total`; null when not sent). */
export interface AlertsFeedData {
  rows: AlertRow[];
  total: number | null;
}

/** GET /tickets/stats — apps/api/src/routes/tickets/tickets.ts */
export interface TicketStats {
  open: number;
  unassigned: number;
  mine: number;
  breached: number;
  atRisk: number;
}

/** GET /patches/compliance — apps/api/src/routes/patches/compliance.ts */
export interface PatchCompliance {
  summary: { total: number; pending: number; installed: number; failed: number; missing: number; skipped: number };
  /** Item percentage (installed over installed + pending). Not shown on the dashboard. */
  compliancePercent: number | null;
  totalDevices: number;
  compliantDevices: number;
  /**
   * #9791 C: compliantDevices over the devices that sent a patch scan, null
   * when none did. The figure the KPI, the card headline and /patches all show.
   * Optional only so a web build ahead of its API still renders.
   */
  devicePercent?: number | null;
  /** Devices that never sent a patch scan: outside the percentage, neither compliant nor in need. */
  notScannedDevices?: number;
  /** #9791 C: devices with an outstanding patch whose latest install failed. */
  failedDevices?: number;
  criticalSummary: { total: number; patched: number; pending: number };
  importantSummary: { total: number; patched: number; pending: number };
  unratedSummary: { total: number; patched: number; pending: number };
  /** W06: present only when the scope has container images to count. */
  containerImages?: { stale: number; current: number; unknown: number };
}

/** GET /security/dashboard — apps/api/src/routes/security/dashboard.ts */
export interface SecurityOverview {
  totalDevices: number;
  atRiskDevices: number;
  unprotectedDevices: number;
  activeThreats: number;
  /** Null when no device was measured. */
  securityScore: number | null;
  trend: Array<{ timestamp: string; score: number }>;
}

/** GET /vulnerabilities/stats — apps/api/src/routes/vulnerabilities.ts */
export interface VulnerabilityStats {
  criticalOpen: number;
  openFindings: number;
  kevCveCount: number;
  kevDeviceCount: number;
  patchReadyFindingCount: number;
  acceptedExpiringSoon: number;
  totalFindings: number;
  lastDetectedAt: string | null;
}

/** Offline rows of POST /devices/query (fields the fleet card uses) */
export interface OfflineDevice {
  id: string;
  displayName?: string | null;
  hostname?: string | null;
  lastSeenAt?: string | null;
  orgId?: string | null;
  maintenanceUntil?: string | null;
}

/** GET /audit-logs/logs rows (fields the activity table uses, with `correction` and `corrects`) */
export interface AuditLogEntry extends AuditCorrectionFields {
  id: string;
  /** Null on an entry of the whole partner or, as `scope` says, of the platform itself. */
  orgId?: string | null;
  scope?: 'partner' | 'platform';
  userName?: string;
  /** `role` is the kind of actor: `user`, `agent`, `api_key`, `system`. */
  user?: { id: string; name: string; email: string; role?: string };
  action: string;
  /** An older server may leave it out. */
  result?: AuditActionResult;
  resourceType?: string;
  targetType?: string;
  target?: string;
  targetName?: string;
  resource?: { type?: string; id?: string; name?: string };
  details?: Record<string, unknown>;
  timestamp: string;
  createdAt?: string;
}
