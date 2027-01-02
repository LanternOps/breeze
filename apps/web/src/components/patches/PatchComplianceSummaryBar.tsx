import { useId } from 'react';
import { AlertTriangle, FileText, Loader2, RefreshCw, RotateCcw, Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { patchDevicePercent } from '../dashboard/PatchComplianceCard';
import { toNumber } from './patchHelpers';
import { formatNumber } from '@/lib/i18n/format';

/**
 * Every number here comes from GET /patches/compliance (#9791 C), computed over
 * the whole counted device set, never from the loaded page of rows.
 */
export type ComplianceSummary = {
  totalDevices: number;
  compliantDevices: number;
  /** compliant / scanned, the same figure the dashboard KPI shows. Null when no device was scanned. */
  devicePercent: number | null;
  /** Outstanding patch totals across all devices. */
  criticalPatches: number;
  approvedPatches: number;
  unapprovedPatches: number;
  failedPatches: number;
  /** W06: distinct container images the registry check could not verify. */
  imagesNotChecked: number;
  /** Devices per status filter (for the filter option labels). */
  counts: {
    all: number;
    compliant: number;
    needsPatches: number;
    notScanned: number;
    failed: number;
    critical: number;
    reboot: number;
    thirdParty: number;
  };
};

export const EMPTY_SUMMARY: ComplianceSummary = {
  totalDevices: 0,
  compliantDevices: 0,
  devicePercent: null,
  criticalPatches: 0,
  approvedPatches: 0,
  unapprovedPatches: 0,
  failedPatches: 0,
  imagesNotChecked: 0,
  counts: { all: 0, compliant: 0, needsPatches: 0, notScanned: 0, failed: 0, critical: 0, reboot: 0, thirdParty: 0 },
};

/** The summary fields of `GET /patches/compliance` (`data`). */
// The body is untyped JSON; every field is read with a fallback.
export function parseComplianceSummary(data: any): ComplianceSummary {
  const counts = data.deviceCounts ?? {};
  const totals = data.outstandingTotals ?? {};
  const totalDevices = toNumber(data.totalDevices ?? 0);
  const compliantDevices = toNumber(data.compliantDevices ?? 0);
  const notScanned = toNumber(counts.notScanned ?? data.notScannedDevices ?? 0);
  return {
    totalDevices,
    compliantDevices,
    // The dashboard card's own derivation, so the two never disagree.
    devicePercent: patchDevicePercent({
      devicePercent: data.devicePercent, compliantDevices, totalDevices, notScannedDevices: notScanned,
    }),
    criticalPatches: toNumber(totals.critical ?? 0),
    approvedPatches: toNumber(totals.approved ?? 0),
    unapprovedPatches: toNumber(totals.unapproved ?? 0),
    failedPatches: toNumber(totals.failed ?? 0),
    imagesNotChecked: toNumber(data.containerImages?.unknown ?? 0),
    counts: {
      all: toNumber(counts.all ?? data.totalDevices ?? 0),
      compliant: toNumber(counts.compliant ?? data.compliantDevices ?? 0),
      needsPatches: toNumber(counts.needsPatches ?? 0),
      notScanned,
      failed: toNumber(counts.failed ?? data.failedDevices ?? 0),
      critical: toNumber(counts.critical ?? 0),
      reboot: toNumber(counts.reboot ?? 0),
      thirdParty: toNumber(counts.thirdParty ?? 0),
    },
  };
}

export interface PatchComplianceSummaryBarProps {
  summary: ComplianceSummary;
  loading: boolean;
  exporting: boolean;
  /** False in the all-organizations view with no ring: the report needs one organization. */
  canExport: boolean;
  /** True once it is known that the role does not grant reports:export, which the report's routes ask for. */
  exportDenied?: boolean;
  onExport(): void;
  onRefresh(): void;
}

/** The compliance tab's summary strip: the totals of every device in scope, the report export and Refresh. */
export function PatchComplianceSummaryBar({ summary, loading, exporting, canExport, exportDenied = false, onExport, onRefresh }: PatchComplianceSummaryBarProps) {
  const { t } = useTranslation('patches');
  const { notScanned } = summary.counts;
  const exportReasonId = useId();
  const exportReason = exportDenied
    ? t('patchComplianceView.export.noPermission')
    : canExport ? undefined : t('patchComplianceView.export.selectOrganization');
  const measuredDevices = summary.totalDevices - notScanned;
  const nonCompliantCount = measuredDevices - summary.compliantDevices;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
        {/* The device % from the API, the same figure the dashboard KPI
            shows, over the devices that sent a scan. An empty fleet has no
            percentage: the table's empty state speaks instead of claiming 0%
            or 100% of nothing. */}
        {summary.devicePercent !== null && (
          <>
            <span className="flex items-center gap-1.5 font-semibold" data-testid="patch-compliance-device-percent">
              <Shield className="h-4 w-4 text-muted-foreground" />
              {t('patchComplianceView.summary.compliantPercent', { percent: formatNumber(summary.devicePercent) })}
            </span>
            <span className="text-muted-foreground">
              {t('patchComplianceView.summary.devices', { compliant: formatNumber(summary.compliantDevices), total: formatNumber(measuredDevices) })}
            </span>
          </>
        )}
        {summary.totalDevices > 0 && summary.devicePercent === null && (
          <span className="text-muted-foreground" data-testid="patch-compliance-none-scanned">{t('patchComplianceView.summary.noneScanned')}</span>
        )}
        {notScanned > 0 && (
          <span className="text-muted-foreground" data-testid="patch-compliance-not-scanned">
            {t('patchComplianceView.summary.notScanned', { count: notScanned, formatted: formatNumber(notScanned) })}
          </span>
        )}
        {nonCompliantCount > 0 && (
          <span className="flex items-center gap-1 text-warning-ink">
            <AlertTriangle className="h-3.5 w-3.5" />
            {t('patchComplianceView.summary.pendingDevices', { count: nonCompliantCount, formatted: formatNumber(nonCompliantCount) })}
          </span>
        )}
        {summary.approvedPatches > 0 && (
          <span className="text-success-ink font-medium">{t('patchComplianceView.summary.approved', { count: summary.approvedPatches, formatted: formatNumber(summary.approvedPatches) })}</span>
        )}
        {summary.unapprovedPatches > 0 && (
          <span className="text-warning-ink font-medium">{t('patchComplianceView.summary.pendingApproval', { count: summary.unapprovedPatches, formatted: formatNumber(summary.unapprovedPatches) })}</span>
        )}
        {summary.failedPatches > 0 && (
          <span className="text-destructive-ink font-medium">{t('patchComplianceView.summary.failedInstalls', { count: summary.failedPatches, formatted: formatNumber(summary.failedPatches) })}</span>
        )}
        {summary.criticalPatches > 0 && (
          <span className="text-destructive-ink font-medium">{t('patchComplianceView.summary.critical', { count: summary.criticalPatches, formatted: formatNumber(summary.criticalPatches) })}</span>
        )}
        {summary.imagesNotChecked > 0 && (
          <span className="text-muted-foreground">{t('patchComplianceView.summary.imagesNotChecked', { count: summary.imagesNotChecked, formatted: formatNumber(summary.imagesNotChecked) })}</span>
        )}
        {summary.counts.reboot > 0 && (
          <span className="flex items-center gap-1 text-warning-ink">
            <RotateCcw className="h-3.5 w-3.5" />
            {t('patchComplianceView.summary.reboot', { count: summary.counts.reboot, formatted: formatNumber(summary.counts.reboot) })}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {exportDenied && <span id={exportReasonId} className="text-xs text-muted-foreground">{exportReason}</span>}
        <button
          type="button"
          onClick={exportDenied ? undefined : onExport}
          disabled={exporting || (!canExport && !exportDenied)}
          // Not `disabled`: the reason must be found with the keyboard too.
          aria-disabled={exportDenied || undefined}
          aria-describedby={exportDenied ? exportReasonId : undefined}
          title={exportReason}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background"
        >
          {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileText className="h-3.5 w-3.5" />}
          {t('patchComplianceView.actions.export')}
        </button>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
          aria-label={t('patchComplianceView.actions.refreshCompliance')}
        >
          <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
