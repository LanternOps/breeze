import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { useOrgStore } from '../../stores/orgStore';
import ConversionLedger from './conversion/ConversionLedger';
import ConversionPendingBanner from './conversion/ConversionPendingBanner';
import PendingPoliciesList from './conversion/PendingPoliciesList';
import LegacyRulesTable from './LegacyRulesTable';
import BuiltInAlertRules from './BuiltInAlertRules';
import LifecycleDefaultsCard from './LifecycleDefaultsCard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError } from '../../lib/runAction';
import { usePermissions } from '../../lib/permissions';
import { EmptyState } from '../shared/EmptyState';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import type { ListLoadError } from '../shared/list/types';
import { ScopeBadge } from '../shared/ScopeBadge';
import { BuiltInBadge } from './BuiltInBadge';
import { Switch } from '../pam/ui';
import AlertsTabStrip from '../alerts/AlertsTabStrip';
import RecommendedMonitors from './RecommendedMonitors';
import { useMonitorListActions, type MonitorRow } from './monitorListActions';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

// Ascending is least severe first.
const SEVERITY_RANK = ['info', 'low', 'medium', 'high', 'critical'];
const DEFAULT_COLUMNS = ['name', 'kind', 'severity', 'deployedTo', 'owner', 'enabled'];
const rowId = (row: MonitorRow) => row.id;
const rowName = (row: MonitorRow) => row.name;

type ListView = 'all' | 'needs-conversion';

export default function MonitorsListPage() {
  usePageHistory();
  const { t, i18n } = useTranslation(['monitoring', 'common']);
  const { can } = usePermissions();
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [view] = useHashState<ListView>('all', (hash) =>
    // The list writes its own `&key=value` pairs after the view name.
    (hash.split('&')[0] === 'needs-conversion' ? 'needs-conversion' : undefined));
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const canWrite = can('alerts', 'write');
  // A monitor for all organizations takes partner-wide access on top.
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide ?? true);
  const showView = (next: ListView) => { window.location.hash = next === 'all' ? '' : next; };
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const [rows, setRows] = useState<MonitorRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ListLoadError | null>(null);

  // Only the newest read may fill the list: an answer for the organization chosen before is dropped.
  const readSeq = useRef(0);
  const listedOrg = useRef(currentOrgId);
  const fetchMonitors = useCallback(async () => {
    const seq = ++readSeq.current;
    if (listedOrg.current !== currentOrgId) {
      // The rows of the organization chosen before are gone at once, and their ticks with them.
      listedOrg.current = currentOrgId;
      setRows([]);
    }
    try {
      setLoading(true);
      setError(null);
      // The organization at the top goes with the request; with all of them chosen, none does.
      const response = await fetchWithAuth(
        currentOrgId ? `/monitor-definitions?orgId=${encodeURIComponent(currentOrgId)}` : '/monitor-definitions',
      );
      if (seq !== readSeq.current) return;
      if (!response.ok) {
        setError({
          kind: response.status === 403 ? 'forbidden' : 'network',
          message: stableT('monitoring:list.errors.fetch'),
        });
        return;
      }
      const data = await response.json();
      if (seq !== readSeq.current) return;
      setRows(Array.isArray(data?.data) ? data.data : []);
      setLedgerRevision((n) => n + 1);
    } catch (err) {
      if (seq !== readSeq.current) return;
      setError({ kind: 'network', message: err instanceof Error ? err.message : stableT('monitoring:list.errors.fetch') });
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [stableT, currentOrgId]);

  useEffect(() => {
    void fetchMonitors();
  }, [fetchMonitors]);

  const handleToggleEnabled = async (row: MonitorRow) => {
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/monitor-definitions/${row.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !row.enabled }),
          }),
        errorFallback: t('monitoring:list.errors.toggle'),
        onUnauthorized: UNAUTHORIZED,
      });
      void fetchMonitors();
    } catch (err) {
      handleActionError(err, t('monitoring:list.errors.toggle'));
    }
  };

  const deployedToLabel = (row: MonitorRow) => {
    const count = row.attachmentCount ?? 0;
    if (count === 0) return t('monitoring:list.notDeployed');
    return t('monitoring:list.policiesCount', { count });
  };

  const renderName = (row: MonitorRow) => (
    <button
      type="button"
      onClick={() => void navigateTo(`/alerts/monitors/${row.id}`)}
      className="text-left text-primary hover:underline"
    >
      {row.name}
    </button>
  );

  const renderEnabledToggle = (row: MonitorRow) => (
    <Switch
      checked={row.enabled}
      onToggle={() => void handleToggleEnabled(row)}
      testId={`monitors-list-enabled-${row.id}`}
      ariaLabel={t('monitoring:list.toggleEnabled', { name: row.name })}
      disabled={!canWrite || (row.partnerId !== null && !canManagePartnerWide)}
      title={!canWrite
        ? t('monitoring:list.readOnly')
        : row.partnerId !== null && !canManagePartnerWide ? t('monitoring:lifecycleDefaults.readOnly') : undefined}
    />
  );

  const refresh = useCallback(() => void fetchMonitors(), [fetchMonitors]);
  const { actions, element } = useMonitorListActions({ rows, refresh });

  const columns = useMemo<ListColumn<MonitorRow>[]>(
    () => [
      {
        id: 'name',
        label: t('monitoring:list.columns.name'),
        cell: renderName,
        sortKey: 'name',
        exportValue: rowName,
        locked: true,
        card: 'title',
      },
      {
        id: 'kind',
        label: t('monitoring:list.columns.kind'),
        cell: (row) => t(/* i18n-dynamic */ `monitoring:kinds.${row.kind}`),
        sortKey: 'kind',
        exportValue: (row) => t(/* i18n-dynamic */ `monitoring:kinds.${row.kind}`),
      },
      {
        id: 'severity',
        label: t('monitoring:list.columns.severity'),
        cell: (row) => t(/* i18n-dynamic */ `monitoring:severities.${row.severity}`),
        sortKey: 'severity',
        exportValue: (row) => SEVERITY_RANK.indexOf(row.severity),
      },
      {
        id: 'deployedTo',
        label: t('monitoring:list.columns.deployedTo'),
        cell: deployedToLabel,
        sortKey: 'deployedTo',
        exportValue: (row) => row.attachmentCount ?? 0,
      },
      {
        id: 'owner',
        label: t('monitoring:list.columns.owner'),
        cell: (row) => (
          <span className="inline-flex items-center gap-1.5">
            <ScopeBadge
              orgId={row.orgId}
              partnerId={row.partnerId}
              isSystem={false}
              orgName={row.orgId ? organizations?.find((org) => org.id === row.orgId)?.name : undefined}
            />
            {row.builtinKey && <BuiltInBadge label={t('monitoring:list.builtIn')} hint={t('monitoring:list.builtInHint')} />}
          </span>
        ),
        card: 'subtitle',
      },
      { id: 'enabled', label: t('monitoring:list.columns.enabled'), cell: renderEnabledToggle },
    ],
    // The cells close over `fetchMonitors`, which follows the organization, and the translator.
    [t, i18n.language, fetchMonitors, organizations, canWrite, canManagePartnerWide],
  );
  const source = useMemo<ListSource<MonitorRow, never>>(
    () => ({ kind: 'static', rows, loading, error, onRetry: refresh }),
    [rows, loading, error, refresh],
  );

  return (
    <div className="space-y-6" data-testid="monitors-list-page">
      <AlertsTabStrip currentPath="/alerts/monitors" />
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('monitoring:list.title')}</h1>
          <p className="text-muted-foreground">{t('monitoring:list.description')}</p>
        </div>
        {canWrite && <button
          type="button"
          data-testid="monitors-list-new"
          onClick={() => void navigateTo('/alerts/monitors/new')}
          className="flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
        >
          <Plus className="h-4 w-4" />
          {t('monitoring:list.new')}
        </button>}
      </div>

      <div id="lifecycle">
        <LifecycleDefaultsCard />
      </div>

      <ConversionPendingBanner orgId={currentOrgId} onReview={() => showView('needs-conversion')} onConverted={() => void fetchMonitors()} revision={ledgerRevision} />
      <div className="flex gap-2" role="tablist" aria-label={t('monitoring:list.views.ariaLabel')}>
        {(['all', 'needs-conversion'] as const).map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={view === v}
            data-testid={`monitors-list-view-${v}`}
            onClick={() => showView(v)}
            className={`rounded-md border px-3 py-1.5 text-sm ${view === v ? 'bg-muted font-medium' : 'hover:bg-muted/50'}`}
          >
            {v === 'all' ? t('monitoring:list.views.all') : t('monitoring:list.views.needsConversion')}
          </button>
        ))}
      </div>
      {view === 'needs-conversion' ? (
        <div className="space-y-6" data-testid="monitors-list-needs-conversion">
          <PendingPoliciesList orgId={currentOrgId} revision={ledgerRevision} />
          <div>
            <h2 className="text-sm font-semibold">{t('monitoring:legacy.title')}</h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('monitoring:legacy.description')}</p>
            <div className="mt-2">
              <LegacyRulesTable onConverted={() => void fetchMonitors()} />
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Only after a successful load: a failed read must never read as "nothing deployed". */}
          {!loading && !error && can('devices', 'write') && <RecommendedMonitors rows={rows} onAttached={() => void fetchMonitors()} />}

          <ObjectList<MonitorRow, never>
            listId="monitors"
            label={t('monitoring:list.title')}
            columns={columns}
            defaultColumns={DEFAULT_COLUMNS}
            source={source}
            getRowId={rowId}
            getRowLabel={rowName}
            actions={actions}
            rowSelection={canWrite}
            states={{
              empty: (
                <EmptyState
                  title={t('monitoring:list.empty')}
                  description={t('monitoring:list.emptyDescription')}
                  testId="monitors-list-empty"
                  action={canWrite && (
                    <button
                      type="button"
                      data-testid="monitors-list-empty-new"
                      onClick={() => void navigateTo('/alerts/monitors/new')}
                      className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
                    >
                      <Plus className="h-4 w-4" />
                      {t('monitoring:list.new')}
                    </button>
                  )}
                />
              ),
            }}
            testId="monitors-list"
          />

          {/* #7626: Breeze-raised alerts (patch failures, reboot pending, policy violations) — on/off only. */}
          <BuiltInAlertRules orgId={currentOrgId} />
        </>
      )}

      <ConversionLedger orgId={currentOrgId ?? undefined} revision={ledgerRevision} onChanged={() => void fetchMonitors()} />

      {element}
    </div>
  );
}
