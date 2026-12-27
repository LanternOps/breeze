import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ArrowLeft, Eye, BarChart3, Play } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { LoadErrorState, LoadingState, NotFoundState, StateRegion, readBody, useRead, type LoadError } from '../shared/states';
import { OverflowTabs, type OverflowTab } from '../shared/OverflowTabs';
import type { Baseline } from './BaselineFormModal';
import BaselineOverviewTab from './BaselineOverviewTab';
import BaselineComplianceTab from './BaselineComplianceTab';
import BaselineApplyTab from './BaselineApplyTab';
import Breadcrumbs from '../layout/Breadcrumbs';
import { usePageItemName } from '../layout/usePageItemName';

const tabs = [
  { id: 'overview', labelKey: 'overview', icon: Eye },
  { id: 'compliance', labelKey: 'compliance', icon: BarChart3 },
  { id: 'apply', labelKey: 'apply', icon: Play },
] as const;

type TabId = (typeof tabs)[number]['id'];

type Props = {
  baselineId?: string;
};

const NOT_FOUND: LoadError = { kind: 'notFound', retryable: false };

async function loadBaseline(url: string, id: string): Promise<{ baseline: Baseline; canManage: boolean }> {
  const body = await readBody<Baseline[] | { data?: Baseline[]; canManage?: boolean } | null>(await fetchWithAuth(url));
  const items = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(items)) throw new Error('The baseline came without a list');
  const baseline = items.find((b) => b.id === id);
  // The route answers a list: a baseline that does not exist is not in it.
  if (!baseline) throw NOT_FOUND;
  return { baseline, canManage: Array.isArray(body) || body?.canManage !== false };
}

export default function BaselineDetailPage({ baselineId }: Props) {
  const { t } = useTranslation(['security', 'common']);
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const read = useRead(
    baselineId ? `/audit-baselines?id=${encodeURIComponent(baselineId)}` : null,
    (url) => loadBaseline(url, baselineId!),
    { keepOnFailure: () => true },
  );

  usePageItemName(read.data?.baseline.name);

  if (!read.data) {
    return (
      <div className="space-y-4">
        <a
          href="/audit-baselines"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('auditBaselinesBaselineDetailPage.backToAuditBaselines')}
        </a>
        <StateRegion label={t('auditBaselinesBaselineDetailPage.breadcrumbs.baseline')}>
          {!baselineId || read.error?.kind === 'notFound' ? (
            <NotFoundState
              object={t('auditBaselinesBaselineDetailPage.object')}
              homeHref="/audit-baselines"
              homeLabel={t('auditBaselinesBaselineDetailPage.backToAuditBaselines')}
              testId="baseline-not-found"
            />
          ) : read.error ? (
            <LoadErrorState
              error={read.error}
              onRetry={read.reload}
              title={t('auditBaselinesBaselineDetailPage.messages.fetchFailed')}
              testId="baseline-failed"
            />
          ) : (
            <LoadingState layout="rows" label={t('auditBaselinesBaselineDetailPage.loading')} testId="baseline-loading" />
          )}
        </StateRegion>
      </div>
    );
  }
  const { baseline, canManage } = read.data;

  return (
    <div className="space-y-6">
      <Breadcrumbs items={[
        { label: t('auditBaselinesBaselineDetailPage.breadcrumbs.auditBaselines'), href: '/audit-baselines' },
        { label: baseline.name || t('auditBaselinesBaselineDetailPage.breadcrumbs.baseline') }
      ]} />

      {read.error && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={read.reload}
          retrying={read.loading}
          testId="baseline-stale"
          retryTestId="baseline-stale-retry"
        />
      )}

      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{baseline.name}</h1>
          <div className="mt-1 flex items-center gap-3">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium',
                baseline.isActive
                  ? 'bg-success/15 text-success-ink border-success/30'
                  : 'bg-muted text-foreground/70 dark:text-muted-foreground border-border'
              )}
            >
              {baseline.isActive
                ? t('auditBaselinesBaselineDetailPage.status.active')
                : t('auditBaselinesBaselineDetailPage.status.inactive')}
            </span>
            <span className="text-sm text-muted-foreground">
              {baseline.osType} &middot; {baseline.profile}
            </span>
          </div>
        </div>
      </div>

      <OverflowTabs
        tabs={tabs.map((tab): OverflowTab => ({
          id: tab.id,
          label: t(/* i18n-dynamic */ `auditBaselinesBaselineDetailPage.tabs.${tab.labelKey}`),
          icon: <tab.icon className="h-4 w-4" />,
        }))}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as TabId)}
        testIdPrefix="baseline-detail-tab-"
      />

      {activeTab === 'overview' && (
        <BaselineOverviewTab baseline={baseline} canManage={canManage} onUpdated={read.reload} />
      )}
      {activeTab === 'compliance' && (
        <BaselineComplianceTab baseline={baseline} />
      )}
      {activeTab === 'apply' && (
        <BaselineApplyTab baseline={baseline} />
      )}
    </div>
  );
}
