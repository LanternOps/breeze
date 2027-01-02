import type { DeviceRow } from '@/lib/deviceList/types';
import type { CisFinding, ComplianceEntry } from './types';

export const CIS_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type CisSeverity = (typeof CIS_SEVERITIES)[number];

/** A check with the devices whose latest result fails it. */
export interface FailedCheck {
  id: string;
  title: string;
  severity: CisSeverity;
  entries: ComplianceEntry[];
}

const severityOf = (finding: CisFinding): CisSeverity => CIS_SEVERITIES.find((severity) => severity === finding.severity) ?? 'medium';

/** The failed checks of these results: the most severe first, then the one that fails on the most devices. */
export function failedChecks(entries: readonly ComplianceEntry[]): FailedCheck[] {
  const checks = new Map<string, FailedCheck>();
  for (const entry of entries) {
    // The one "check" of a scan that measured nothing is the failure itself.
    if (entry.result.score === null) continue;
    const seen = new Set<string>();
    for (const finding of entry.result.findings ?? []) {
      const id = finding.checkId;
      if (!id || seen.has(id) || (finding.status !== 'fail' && finding.status !== 'failed')) continue;
      seen.add(id);
      const check = checks.get(id) ?? { id, title: finding.title ?? '', severity: severityOf(finding), entries: [] };
      check.entries.push(entry);
      checks.set(id, check);
    }
  }
  return [...checks.values()].sort((a, b) =>
    CIS_SEVERITIES.indexOf(a.severity) - CIS_SEVERITIES.indexOf(b.severity)
    || b.entries.length - a.entries.length
    || a.id.localeCompare(b.id, undefined, { numeric: true }));
}

/** The device of a result as a row of the shared device list; what the result does not carry is null. */
export function cisDeviceRow({ device, result }: ComplianceEntry, orgName: string): DeviceRow {
  return {
    rowId: `agent:${device.id}`,
    id: device.id,
    class: 'agent',
    orgId: result.orgId,
    orgName,
    siteId: null,
    siteName: null,
    agentId: null,
    hostname: device.hostname,
    displayName: device.displayName ?? null,
    status: device.status,
    os: device.osType || null,
    osVersion: null,
    osBuild: null,
    architecture: null,
    deviceRole: null,
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: null,
    ramPercent: null,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
  };
}
