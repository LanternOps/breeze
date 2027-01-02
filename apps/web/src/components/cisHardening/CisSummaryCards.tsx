import { Activity, AlertTriangle, ClipboardCheck, Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { CisSummary } from './types';
import { formatNumber } from '@/lib/i18n/format';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import HelpTooltip from '../shared/HelpTooltip';

interface CisSummaryCardsProps {
  summary: CisSummary;
  baselinesCount: number;
  pendingRemediations: number;
}

/** A number that opens the list of what it counts. */
function CountLink({ hash, label, count }: { hash: string; label: string; count: number }) {
  return (
    <HashLink hash={hash} aria-label={`${label}: ${formatNumber(count)}`} className={ENTITY_LINK_CLASS}>
      {formatNumber(count)}
    </HashLink>
  );
}

export default function CisSummaryCards({ summary, baselinesCount, pendingRemediations }: CisSummaryCardsProps) {
  const { t } = useTranslation('security');
  const score = summary.averageScore;
  const scoreColor = score === null ? 'text-muted-foreground' : score >= 80 ? 'text-success-ink' : score >= 60 ? 'text-warning-ink' : 'text-destructive-ink';
  const failingDevices = summary.failingDevices;

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="rounded-full border bg-muted/30 p-2">
            <Activity className="h-4 w-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">
              {t('cisHardeningCisSummaryCards.averageScore')}
              <HelpTooltip text={t('cisHardeningCisSummaryCards.averageScoreTooltip')} />
            </p>
            <p
              data-testid="cis-summary-average-score"
              className={cn('font-semibold', score === null ? 'text-sm' : 'text-xl', scoreColor)}
            >
              {score === null ? ((summary.scanFailedDevices ?? 0) > 0 ? t('cisHardeningCisComplianceRow.scanFailed') : t('cisHardeningCisSummaryCards.notScannedYet')) : `${Math.round(score)}%`}
            </p>
          </div>
        </div>
        {score !== null && (
          <div data-testid="cis-summary-score-bar" className="mt-3 h-1.5 w-full rounded-full bg-muted">
            <div
              className={cn('h-1.5 rounded-full', score >= 80 ? 'bg-success' : score >= 60 ? 'bg-warning-strong' : 'bg-destructive')}
              style={{ width: `${score}%` }}
            />
          </div>
        )}
      </div>

      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="rounded-full border bg-muted/30 p-2">
            <AlertTriangle className="h-4 w-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">{t('cisHardeningCisSummaryCards.failingDevices')}</p>
            <p data-testid="cis-summary-failing-devices" className={cn('text-xl font-semibold', failingDevices > 0 ? 'text-destructive-ink' : 'text-foreground')}>
              {failingDevices}
            </p>
            {(summary.scanFailedDevices ?? 0) > 0 && (
              <p data-testid="cis-summary-scan-failed" className="text-xs text-muted-foreground">
                {t('cisHardeningCisSummaryCards.scanFailed', { count: summary.scanFailedDevices })}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="rounded-full border bg-muted/30 p-2">
            <Layers className="h-4 w-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">{t('cisHardeningCisSummaryCards.activeBaselines')}</p>
            <p data-testid="cis-summary-active-baselines" className="text-xl font-semibold">
              <CountLink hash="baselines&active=true" label={t('cisHardeningCisSummaryCards.activeBaselines')} count={baselinesCount} />
            </p>
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="rounded-full border bg-muted/30 p-2">
            <ClipboardCheck className="h-4 w-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">
              {t('cisHardeningCisSummaryCards.pendingRemediations')}
              <HelpTooltip text={t('cisHardeningCisSummaryCards.pendingRemediationsTooltip')} />
            </p>
            <p data-testid="cis-summary-pending-remediations" className={cn('text-xl font-semibold', pendingRemediations > 0 ? 'text-warning-ink' : 'text-foreground')}>
              <CountLink
                hash="remediations&status=pending_approval"
                label={t('cisHardeningCisSummaryCards.pendingRemediations')}
                count={pendingRemediations}
              />
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
