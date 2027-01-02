export type CisSummary = {
  devicesAudited: number;
  /** Null when there are no scan results: nothing was measured. */
  averageScore: number | null;
  /** Devices, over the active baselines and the scans that measured something. */
  failingDevices: number;
  compliantDevices: number;
  /** Devices with a latest scan that failed or evaluated nothing. */
  scanFailedDevices?: number;
};

export type CisFinding = {
  checkId?: string;
  title?: string;
  severity?: string;
  status?: string;
  message?: string;
};

export type ComplianceEntry = {
  result: {
    id: string;
    orgId: string;
    deviceId: string;
    baselineId: string;
    checkedAt: string;
    totalChecks: number;
    passedChecks: number;
    failedChecks: number;
    /** Null when the scan measured nothing; `scanFailure` says why. */
    score: number | null;
    scanFailure?: { kind: 'failed' | 'nothing_evaluated'; reason: string | null } | null;
    findings: CisFinding[];
  };
  baseline: {
    id: string;
    orgId: string;
    name: string;
    osType: string;
    level: string;
  };
  device: {
    id: string;
    hostname: string;
    displayName?: string | null;
    osType: string;
    status: string;
  };
};

export type Baseline = {
  id: string;
  // Dual ownership (#2135): exactly one of these is set. A partner-wide
  // baseline has `orgId: null` and applies to every org under the partner;
  // an org-owned one has `partnerId: null`. Ownership is immutable after
  // create, so neither field is ever sent on an update.
  orgId: string | null;
  partnerId: string | null;
  name: string;
  osType: string;
  level: string;
  benchmarkVersion: string;
  scanSchedule?: { enabled?: boolean; intervalHours?: number; nextScanAt?: string | null } | null;
  /** Ids of checks that do not count. Set through the API; the page shows them. */
  customExclusions?: string[] | null;
  // Stored approval of the recurring scan. 'reapproval_required' = the
  // scheduler skips this baseline until a user with devices:execute saves it.
  scheduleApproval?: {
    // 'legacy_grandfathered' = saved before approvals existed; keeps running
    // while its creator holds devices:execute (no badge).
    status: 'approved' | 'legacy_grandfathered' | 'reapproval_required' | 'not_scheduled';
    // 'approver_invalid' = the approver (or legacy creator) is inactive or no
    // longer has devices:execute; scheduled scans stopped.
    reason?: 'approver_invalid' | 'not_approved' | 'invalid_approval' | null;
    approvedBy: string | null;
    approverName?: string | null;
    approvedAt: string | null;
    checkStatus?: 'ok' | 'approver_invalid' | 'lookup_failed' | null;
    checkStatusSince?: string | null;
  };
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
};
