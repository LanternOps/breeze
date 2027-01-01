import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn, formatRelativeTime } from '@/lib/utils';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { DeviceCell } from '../shared/list';
import { MissingValue } from '../shared/states/MissingValue';
import { CisBaselineLink } from './CisBaselineLink';
import type { ComplianceEntry } from './types';

const severityBadge: Record<string, string> = {
  low: 'bg-blue-500/20 text-blue-700 border-blue-500/30',
  medium: 'bg-yellow-500/20 text-yellow-800 border-yellow-500/40',
  high: 'bg-orange-500/20 text-orange-700 border-orange-500/40',
  critical: 'bg-red-500/20 text-red-700 border-red-500/40',
};

interface CisComplianceRowProps {
  entry: ComplianceEntry;
}

export default function CisComplianceRow({ entry }: CisComplianceRowProps) {
  const { t } = useTranslation('security');
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const showOrg = useShowRowOrganization();
  const { result, baseline, device } = entry;
  const name = deviceDisplayLabel(device.displayName, device.hostname, device.id);
  const { score, scanFailure } = result;
  const scoreColor = score === null ? '' : score >= 80 ? 'bg-emerald-500' : score >= 60 ? 'bg-amber-500' : 'bg-red-500';

  // The one "check" of a scan that failed is the failure itself, which the row already names.
  const failedFindings = score === null ? [] : (result.findings ?? []).filter(
    (f) => f.status === 'fail' || f.status === 'failed'
  );

  return (
    <>
      <tr
        className="cursor-pointer text-sm hover:bg-muted/40"
        data-testid={`cis-compliance-row-${result.id}`}
        onClick={(event) => {
          // A link in the row goes where it says and leaves the row as it is.
          if (!(event.target as Element).closest('a')) setExpanded(!expanded);
        }}
      >
        <td className="px-4 py-3">
          {/* Its press reaches the row, which opens or closes. */}
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            aria-label={t('cisHardeningCisComplianceRow.toggle', { device: name })}
            data-testid={`cis-compliance-toggle-${result.id}`}
            className="rounded-md p-1 hover:bg-muted"
          >
            {expanded ? (
              <ChevronDown className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            )}
          </button>
        </td>
        <td className="px-4 py-3 font-medium" title={device.hostname}>
          <DeviceCell
            device={{ id: device.id, name, hostname: device.hostname, status: device.status }}
            showOrg={false}
          />
          {showOrg && <div className="truncate text-xs font-normal"><RowOrganization orgId={result.orgId} /></div>}
        </td>
        <td className="px-4 py-3"><CisBaselineLink id={baseline.id} name={baseline.name} /></td>
        <td className="px-4 py-3 uppercase text-muted-foreground">{device.osType}</td>
        <td className="px-4 py-3">
          {score === null ? (
            <div className="max-w-xs" data-testid={`cis-scan-failed-${result.id}`}>
              <p className="text-xs font-medium">{t('cisHardeningCisComplianceRow.scanFailed')}</p>
              <p className="wrap-break-word text-xs text-muted-foreground">
                {scanFailure?.reason ?? (scanFailure?.kind === 'nothing_evaluated'
                  ? t('cisHardeningCisComplianceRow.nothingEvaluated')
                  : t('cisHardeningCisComplianceRow.noReason'))}
              </p>
            </div>
          ) : (
          <div className="flex items-center gap-2">
            <div className="h-1.5 w-16 rounded-full bg-muted">
              <div
                className={cn('h-1.5 rounded-full', scoreColor)}
                style={{ width: `${score}%` }}
              />
            </div>
            <span className="text-xs font-medium">{score}%</span>
          </div>
          )}
        </td>
        <td className="px-4 py-3 text-muted-foreground">{score === null ? <MissingValue reason="notApplicable" /> : result.failedChecks}</td>
        <td className="px-4 py-3 text-xs text-muted-foreground">
          {formatRelativeTime(new Date(result.checkedAt))}
        </td>
      </tr>
      {expanded && failedFindings.length > 0 && (
        <tr id={detailId}>
          <td colSpan={7} className="bg-muted/20 px-4 py-3">
            <div className="space-y-2">
              {failedFindings.map((finding, idx) => (
                <div
                  key={finding.checkId ?? idx}
                  className="flex items-start gap-3 rounded-md border bg-card px-3 py-2 text-sm"
                >
                  <span
                    className={cn(
                      'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold',
                      severityBadge[finding.severity ?? 'medium'] ?? severityBadge.medium
                    )}
                  >
                    {t(/* i18n-dynamic */ `cisHardeningCisComplianceRow.severity.${finding.severity ?? 'medium'}`, {
                      defaultValue: finding.severity ?? 'medium',
                    })}
                  </span>
                  <code className="font-mono text-xs text-muted-foreground">{finding.checkId}</code>
                  <span className="flex-1">{finding.title}</span>
                  {finding.message && (
                    <span className="text-xs text-muted-foreground">{finding.message}</span>
                  )}
                </div>
              ))}
            </div>
          </td>
        </tr>
      )}
      {expanded && failedFindings.length === 0 && (
        <tr id={detailId}>
          <td colSpan={7} className="bg-muted/20 px-4 py-3 text-center text-sm text-muted-foreground">
            {score === null ? t('cisHardeningCisComplianceRow.nothingEvaluated') : t('cisHardeningCisComplianceRow.noFailedFindings')}
          </td>
        </tr>
      )}
    </>
  );
}
