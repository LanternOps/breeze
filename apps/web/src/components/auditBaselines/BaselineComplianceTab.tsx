import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import type { Baseline } from './BaselineFormModal';

type ComplianceSummary = {
  totalDevices: number;
  compliant: number;
  nonCompliant: number;
  averageScore: number;
  baselines: Array<{
    baselineId: string;
    baselineName: string;
    osType: string;
    total: number;
    compliant: number;
    nonCompliant: number;
    averageScore: number;
  }>;
};

type Props = {
  baseline: Baseline;
};

function scoreColor(score: number): string {
  if (score >= 90) return 'text-success-ink';
  if (score >= 70) return 'text-warning-ink';
  return 'text-destructive-ink';
}

export default function BaselineComplianceTab({ baseline }: Props) {
  const { t } = useTranslation('security');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [summary, setSummary] = useState<ComplianceSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const fetchResults = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      const params = new URLSearchParams();
      params.set('baselineId', baseline.id);
      if (currentOrgId) params.set('orgId', currentOrgId);
      const response = await fetchWithAuth(`/audit-baselines/compliance?${params.toString()}`);
      if (!response.ok) throw new Error(t('auditBaselinesBaselineComplianceTab.messages.fetchFailed'));
      const data: ComplianceSummary = await response.json();
      setSummary(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auditBaselinesBaselineComplianceTab.messages.genericError'));
    } finally {
      setLoading(false);
    }
  }, [baseline.id, currentOrgId]);

  useEffect(() => {
    fetchResults();
  }, [fetchResults]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('auditBaselinesBaselineComplianceTab.loading')}</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchResults}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('auditBaselinesBaselineComplianceTab.actions.tryAgain')}
        </button>
      </div>
    );
  }

  const baselineSummary = summary?.baselines.find((b) => b.baselineId === baseline.id);

  if (!summary || !baselineSummary || baselineSummary.total === 0) {
    return (
      <div className="rounded-lg border bg-card p-8 text-center shadow-xs">
        <h3 className="text-sm font-semibold">{t('auditBaselinesBaselineComplianceTab.empty.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('auditBaselinesBaselineComplianceTab.empty.description')}
          {!baseline.isActive && t('auditBaselinesBaselineComplianceTab.empty.inactiveSuffix')}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">{t('auditBaselinesBaselineComplianceTab.cards.devicesEvaluated')}</p>
          <p className="mt-1 text-xl font-semibold">{baselineSummary.total}</p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">{t('auditBaselinesBaselineComplianceTab.cards.compliant')}</p>
          <p className="mt-1 text-xl font-semibold text-success-ink">
            {baselineSummary.compliant}
            <span className="ml-1 text-sm font-normal text-muted-foreground">
              ({baselineSummary.total > 0
                ? Math.round((baselineSummary.compliant / baselineSummary.total) * 100)
                : 0}%)
            </span>
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">{t('auditBaselinesBaselineComplianceTab.cards.averageScore')}</p>
          <p className={cn('mt-1 text-xl font-semibold', scoreColor(baselineSummary.averageScore))}>
            {baselineSummary.averageScore}
          </p>
        </div>
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h3 className="text-sm font-semibold">{t('auditBaselinesBaselineComplianceTab.deviceResults')}</h3>

        <p className="mt-4 text-sm text-muted-foreground">
          {t('auditBaselinesBaselineComplianceTab.summary', {
            compliant: baselineSummary.compliant,
            nonCompliant: baselineSummary.nonCompliant,
          })}
        </p>
      </div>
    </div>
  );
}
