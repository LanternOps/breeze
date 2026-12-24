import { AlertTriangle, FileText, Loader2, RefreshCw, RotateCcw, Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { toNumber } from './patchHelpers';

/**
 * Every number here comes from GET /patches/compliance (#9791 C), computed over
 * the whole counted device set, never from the loaded page of rows.
 */
export type ComplianceSummary = {
  totalDevices: number;
  compliantDevices: number;
  /** compliant / total, the same figure the dashboard KPI shows. */
  devicePercent: number;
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
    failed: number;
    critical: number;
    reboot: number;
    thirdParty: number;
  };
};

export const EMPTY_SUMMARY: ComplianceSummary = {
  totalDevices: 0,
  compliantDevices: 0,
  devicePercent: 0,
  criticalPatches: 0,
  approvedPatches: 0,
  unapprovedPatches: 0,
  failedPatches: 0,
  imagesNotChecked: 0,
  counts: { all: 0, compliant: 0, needsPatches: 0, failed: 0, critical: 0, reboot: 0, thirdParty: 0 },
};

/** The summary fields of `GET /patches/compliance` (`data`). */
// The body is untyped JSON; every field is read with a fallback.
export function parseComplianceSummary(data: any): ComplianceSummary {
  const counts = data.deviceCounts ?? {};
  const totals = data.outstandingTotals ?? {};
  const totalDevices = toNumber(data.totalDevices ?? 0);
  const compliantDevices = toNumber(data.compliantDevices ?? 0);
  return {
    totalDevices,
    compliantDevices,
    // Same derivation as the dashboard card's fallback, so the two never
    // disagree if the field is ever absent.
    devicePercent: typeof data.devicePercent === 'number'
      ? data.devicePercent
      : totalDevices > 0 ? Math.round((compliantDevices / totalDevices) * 100) : 0,
    criticalPatches: toNumber(totals.critical ?? 0),
    approvedPatches: toNumber(totals.approved ?? 0),
    unapprovedPatches: toNumber(totals.unapproved ?? 0),
    failedPatches: toNumber(totals.failed ?? 0),
    imagesNotChecked: toNumber(data.containerImages?.unknown ?? 0),
    counts: {
      all: toNumber(counts.all ?? data.totalDevices ?? 0),
      compliant: toNumber(counts.compliant ?? data.compliantDevices ?? 0),
      needsPatches: toNumber(counts.needsPatches ?? 0),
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
  onExport(): void;
  onRefresh(): void;
}

/** The compliance tab's summary strip: the totals of every device in scope, the report export and Refresh. */
export function PatchComplianceSummaryBar({ summary, loading, exporting, canExport, onExport, onRefresh }: PatchComplianceSummaryBarProps) {
  const { t } = useTranslation('patches');
  const nonCompliantCount = summary.totalDevices - summary.compliantDevices;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
        {/* The device % from the API, the same figure the dashboard KPI
            shows. An empty fleet has no percentage: the table's empty state
            speaks instead of claiming 0% or 100% of nothing. */}
        {summary.totalDevices > 0 && (
          <>
            <span className="flex items-center gap-1.5 font-semibold" data-testid="patch-compliance-device-percent">
              <Shield className="h-4 w-4 text-muted-foreground" />
              {t('patchComplianceView.summary.compliantPercent', { percent: summary.devicePercent })}
            </span>
            <span className="text-muted-foreground">
              {t('patchComplianceView.summary.devices', { compliant: summary.compliantDevices, total: summary.totalDevices })}
            </span>
          </>
        )}
        {nonCompliantCount > 0 && (
          <span className="flex items-center gap-1 text-warning-ink">
            <AlertTriangle className="h-3.5 w-3.5" />
            {t('patchComplianceView.summary.pendingDevices', { count: nonCompliantCount })}
          </span>
        )}
        {summary.approvedPatches > 0 && (
          <span className="text-success-ink font-medium">{t('patchComplianceView.summary.approved', { count: summary.approvedPatches })}</span>
        )}
        {summary.unapprovedPatches > 0 && (
          <span className="text-warning-ink font-medium">{t('patchComplianceView.summary.pendingApproval', { count: summary.unapprovedPatches })}</span>
        )}
        {summary.failedPatches > 0 && (
          <span className="text-destructive-ink font-medium">{t('patchComplianceView.summary.failedInstalls', { count: summary.failedPatches })}</span>
        )}
        {summary.criticalPatches > 0 && (
          <span className="text-destructive-ink font-medium">{t('patchComplianceView.summary.critical', { count: summary.criticalPatches })}</span>
        )}
        {summary.imagesNotChecked > 0 && (
          <span className="text-muted-foreground">{t('patchComplianceView.summary.imagesNotChecked', { count: summary.imagesNotChecked })}</span>
        )}
        {summary.counts.reboot > 0 && (
          <span className="flex items-center gap-1 text-warning-ink">
            <RotateCcw className="h-3.5 w-3.5" />
            {t('patchComplianceView.summary.reboot', { count: summary.counts.reboot })}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onExport}
          disabled={exporting || !canExport}
          title={!canExport ? t('patchComplianceView.export.selectOrganization') : undefined}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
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
