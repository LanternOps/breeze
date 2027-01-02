import { useCallback, useEffect, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ClipboardCheck, Layers, ListChecks, Loader2, RefreshCw } from 'lucide-react';
import { parseHashGrammar } from '@/lib/hashParams';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { useHashState } from '@/lib/useHashState';
import { orgAgnosticListHash } from '@/lib/useListUrlState';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { readOpenCisBaseline } from './CisBaselineLink';
import CisSummaryCards from './CisSummaryCards';
import CisComplianceTab from './CisComplianceTab';
import CisBaselinesTab from './CisBaselinesTab';
import CisRemediationsTab from './CisRemediationsTab';
import { LoadingState } from '../shared/states';
import type { CisSummary } from './types';
import { CIS_FILTERS, CIS_TABS, type CisTab } from './useCisList';

// Not the baseline of the results: it can belong to the organization before.
const { osType, score } = CIS_FILTERS.compliance;
const KEPT_HASH = { tabs: CIS_TABS, filters: { osType, score, ...CIS_FILTERS.baselines, ...CIS_FILTERS.remediations } };

const TAB_TEST_ID = 'cis-tab-';
const TAB_ICONS = { compliance: ListChecks, baselines: Layers, remediations: ClipboardCheck } as const;

const tabOf = (hash: string): CisTab | undefined => CIS_TABS.find((tab) => tab === parseHashGrammar(hash, CIS_TABS).tab);

export default function CisHardeningPage() {
  usePageHistory();
  const { t } = useTranslation('security');
  // `fetchWithAuth` already appends the selected org to every /cis URL, so the
  // explicit param below is belt-and-braces (it also documents the dependency
  // at the call site). What actually matters is that `currentOrgId` is in the
  // callback deps: the org store hydrates asynchronously, so the first render
  // of a cold session fetches with no org and must re-fetch once one resolves.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [activeTab, setActiveTab] = useHashState<CisTab>('compliance', tabOf);
  const [openBaseline] = useHashState<string | null>(null, (hash) => readOpenCisBaseline(hash).baseline);
  // Another tab, another baseline, Back or a link asks first when a form or a request holds text.
  const forms = useUnsavedForms({
    view: JSON.stringify([activeTab, openBaseline]),
    viewOf: (hash) => JSON.stringify([tabOf(hash) ?? 'compliance', readOpenCisBaseline(hash).baseline]),
  });
  // The tab and what narrows its list stay when the header switches the organization.
  useEffect(() => keepHashAcrossOrgSwitch(() => orgAgnosticListHash(window.location.hash, KEPT_HASH)), []);
  const [loading, setLoading] = useState(true);
  // Each belongs to the organization it was read for, and is not shown for another.
  const [failure, setFailure] = useState<{ orgId: string | null } | null>(null);
  const [counts, setCounts] = useState<{ orgId: string | null; summary: CisSummary; baselines: number; pending: number } | null>(null);
  const failed = failure?.orgId === currentOrgId;
  const shown = counts?.orgId === currentOrgId ? counts : null;
  const [refreshKey, setRefreshKey] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const fetchSummary = useCallback(async () => {
    // The failure stays set until a read succeeds, so a retry does not unmount the
    // tabs below (and what is being typed in them).
    setLoading(true);

    // That cold-session re-fetch puts two bursts in flight at once. Without a
    // guard the slower unscoped one can land last and overwrite the org-scoped
    // totals — fleet-wide numbers sitting above a single-org table, sticky
    // until the next manual refresh.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const orgParam = currentOrgId ? `&orgId=${encodeURIComponent(currentOrgId)}` : '';
      const init = { signal: controller.signal };
      const [complianceRes, baselinesRes, remediationsRes] = await Promise.all([
        fetchWithAuth(`/cis/compliance?limit=1${orgParam}`, init),
        fetchWithAuth(`/cis/baselines?active=true&limit=1${orgParam}`, init),
        fetchWithAuth(`/cis/remediations?status=pending_approval&limit=1${orgParam}`, init),
      ]);

      if (!complianceRes.ok) throw new Error(`${complianceRes.status} ${complianceRes.statusText}`);
      if (!baselinesRes.ok) throw new Error(`${baselinesRes.status} ${baselinesRes.statusText}`);
      if (!remediationsRes.ok) throw new Error(`${remediationsRes.status} ${remediationsRes.statusText}`);

      const complianceData = await complianceRes.json();
      const baselinesData = await baselinesRes.json();
      const remediationsData = await remediationsRes.json();

      if (!complianceData.summary) throw new Error('compliance answer without a summary');

      // An aborted read can still end here when its answer was already on its way.
      if (abortRef.current !== controller) return;
      setCounts({
        orgId: currentOrgId,
        summary: complianceData.summary,
        baselines: baselinesData.pagination?.total ?? 0,
        pending: remediationsData.pagination?.total ?? 0,
      });
      setFailure(null);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      // A burst that was superseded must not fail the one that replaced it.
      if (abortRef.current !== controller) return;
      console.error('[CisHardeningPage] summary could not be read:', err);
      setFailure({ orgId: currentOrgId });
    } finally {
      // Only the newest request may clear the spinner: an aborted one still
      // runs its `finally`, and clearing there would render the page as loaded
      // while its replacement is still in flight.
      if (abortRef.current === controller) setLoading(false);
    }
  }, [currentOrgId]);

  useEffect(() => {
    fetchSummary();
    return () => abortRef.current?.abort();
  }, [fetchSummary, refreshKey]);

  const handleRefresh = () => setRefreshKey((k) => k + 1);

  return (
    <UnsavedFormsContext.Provider value={forms.register}>
    <div className="space-y-6">
      <PageHeader
        title={t('cisHardeningCisHardeningPage.title')}
        description={t('cisHardeningCisHardeningPage.description')}
        actions={(
          <button
            type="button"
            onClick={handleRefresh}
            disabled={loading}
            className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted disabled:opacity-60"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {t('cisHardeningCisHardeningPage.actions.refresh')}
          </button>
        )}
      />

      {loading && !counts && !failure ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : (
        <>
          {failed && (
            <div
              role="alert"
              data-testid="cis-summary-error"
              className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center"
            >
              <p className="text-sm text-destructive">{t('cisHardeningCisHardeningPage.messages.loadFailed')}</p>
              <button
                type="button"
                onClick={handleRefresh}
                disabled={loading}
                className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
              >
                {t('common:actions.retry')}
              </button>
            </div>
          )}
          {!failed && shown && (
            <CisSummaryCards summary={shown.summary} baselinesCount={shown.baselines} pendingRemediations={shown.pending} />
          )}
          {!failed && !shown && <LoadingState layout="cards" rows={4} testId="cis-summary-loading" />}

          <OverflowTabs
            tabs={CIS_TABS.map((id) => {
              const Icon = TAB_ICONS[id];
              return {
                id,
                label: t(/* i18n-dynamic */ `cisHardeningCisHardeningPage.tabs.${id}`),
                icon: <Icon className="h-4 w-4" aria-hidden="true" />,
              };
            })}
            activeTab={activeTab}
            onTabChange={(id) => {
              if (id === activeTab) return;
              forms.leaveView(() => {
                // Each list keeps its own search and page after the tab; another tab starts clean.
                window.location.hash = id;
                setActiveTab(id as CisTab);
              });
            }}
            testIdPrefix={TAB_TEST_ID}
            mobileMode="scroll"
            ariaLabel={t('cisHardeningCisHardeningPage.title')}
          />

          <div role="tabpanel" id={overflowPanelId(activeTab, TAB_TEST_ID)} aria-labelledby={overflowTabId(activeTab, TAB_TEST_ID)}>
            {activeTab === 'compliance' && <CisComplianceTab refreshKey={refreshKey} />}
            {activeTab === 'baselines' && <CisBaselinesTab refreshKey={refreshKey} onMutate={handleRefresh} />}
            {activeTab === 'remediations' && <CisRemediationsTab refreshKey={refreshKey} onMutate={handleRefresh} />}
          </div>
        </>
      )}
      {forms.leaveViewDialog}
    </div>
    </UnsavedFormsContext.Provider>
  );
}
