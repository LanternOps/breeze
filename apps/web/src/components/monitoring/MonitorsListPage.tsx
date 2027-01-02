import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { useOrgStore } from '../../stores/orgStore';
import { useReadOrgId } from '@/hooks/useReadOrgId';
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
import { throwIfNotOk, errorKindOf } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError } from '../../lib/runAction';
import { usePermissions } from '../../lib/permissions';
import { URL_CHANGE_EVENT } from '../../lib/replaceUrl';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import { EmptyState } from '../shared/EmptyState';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { ObjectList, parseListHash, type ListColumn, type ListSource } from '../shared/list';
import type { ListLoadError, ListQueryState } from '../shared/list/types';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { showToast } from '../shared/Toast';
import { ScopeBadge } from '../shared/ScopeBadge';
import { BuiltInBadge } from './BuiltInBadge';
import { Switch } from '../pam/ui';
import AlertsTabStrip from '../alerts/AlertsTabStrip';
import { TabIntro } from '../shared/TabIntro';
import RecommendedMonitors from './RecommendedMonitors';
import MonitorFilterBar from './MonitorFilterBar';
import MonitorPoliciesDialog from './MonitorPoliciesDialog';
import { asksBeforeDisable, useMonitorListActions, type MonitorRow } from './monitorListActions';
import { MONITORS_LIST, rememberMonitorsList } from './monitorsListAddress';
import { hashAcrossOrgSwitch, hashForView, matchesMonitor, monitorFilterSupports, viewFromHash, type MonitorsView } from './monitorFilterQuery';
import { useMonitorQuery } from './useMonitorQuery';
import { useRowWrites } from './useRowWrites';
import { useSwitchFocus } from './useSwitchFocus';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

// Ascending is least severe first.
const SEVERITY_RANK = ['info', 'low', 'medium', 'high', 'critical'];
// The switch stands beside the name: on a laptop the end of the row lies under the menu column.
const DEFAULT_COLUMNS = ['name', 'enabled', 'kind', 'severity', 'deployedTo', 'owner'];
const rowId = (row: MonitorRow) => row.id;
const rowName = (row: MonitorRow) => row.name;
const NO_ROWS: MonitorRow[] = [];

const VIEW_TAB = 'monitors-list-view-';
/** The bar's button: Filters on a phone, Add filter elsewhere. A refused read takes the bar away too: then the open view. */
const FOCUS_FALLBACKS = ['monitors-filter-filters', 'monitors-filter-add', `${VIEW_TAB}all`];

export default function MonitorsListPage() {
  usePageHistory();
  const { t, i18n } = useTranslation(['monitoring', 'common']);
  const { can } = usePermissions();
  // The list writes its own `&key=value` pairs after the view name.
  const [view] = useHashState<MonitorsView>('all', viewFromHash);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const readOrgId = useReadOrgId();
  const organizations = useOrgStore((s) => s.organizations);
  const namesLoaded = useOrgStore((s) => s.organizationsLoaded);
  const namesFailed = useOrgStore((s) => s.organizationsFailure) !== null;
  const canWrite = can('alerts', 'write');
  // A monitor for all organizations takes partner-wide access on top.
  const userId = useAuthStore((s) => s.user?.id);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide ?? true);
  const showView = (next: MonitorsView) => { window.location.hash = hashForView(window.location.hash, next); };
  useEffect(() => keepHashAcrossOrgSwitch(() => hashAcrossOrgSwitch(window.location.hash)), []);
  // The way back from a monitor opens this list as it was last shown.
  useEffect(() => {
    const remember = () => {
      // The address of the page that follows is not the list's.
      if (window.location.pathname.replace(/\/$/, '') === MONITORS_LIST) rememberMonitorsList(userId, currentOrgId, window.location.hash);
    };
    remember();
    window.addEventListener('hashchange', remember);
    window.addEventListener(URL_CHANGE_EVENT, remember);
    return () => {
      window.removeEventListener('hashchange', remember);
      window.removeEventListener(URL_CHANGE_EVENT, remember);
    };
  }, [userId, currentOrgId]);
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const [rows, setRows] = useState<MonitorRow[]>([]);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setFailure] = useState<{ cause: unknown } | null>(null);
  const error = useMemo<ListLoadError | null>(() => {
    if (!failure) return null;
    const refused = errorKindOf(failure.cause) === 'denied';
    return refused ? { kind: 'forbidden', message: '' } : { kind: 'network', message: friendlyFetchError(failure.cause, t('monitoring:list.errors.fetch')) };
  }, [failure, t]);

  // Only the newest read may fill the list: an answer for the organization chosen before is dropped.
  const readSeq = useRef(0);
  const listedOrg = useRef(readOrgId);
  // For what was asked under one organization and ends under another.
  const orgNow = useRef(readOrgId);
  orgNow.current = readOrgId;
  const { busy, begin, written, end, settle } = useRowWrites();
  const fetchMonitors = useCallback(async () => {
    // Asked for by a write of the organization chosen before: its rows are not of this list.
    if (orgNow.current !== readOrgId) return;
    const seq = ++readSeq.current;
    if (listedOrg.current !== readOrgId) {
      // The rows of the organization chosen before are gone at once, and their ticks with them.
      listedOrg.current = readOrgId;
      setRows([]);
      setFailure(null);
    }
    try {
      // An error stays until an answer comes: the rows under it are old.
      setLoading(true);
      // The organization at the top goes with the request; with all of them chosen, none does.
      const response = await fetchWithAuth(
        readOrgId ? `/monitor-definitions?orgId=${encodeURIComponent(readOrgId)}` : '/monitor-definitions',
      );
      if (seq !== readSeq.current) return;
      throwIfNotOk(response);
      const data = await response.json();
      if (seq !== readSeq.current) return;
      if (!Array.isArray(data?.data)) throw new TypeError('the answer held no list of monitors');
      setRows(data.data);
      setFailure(null);
      setLedgerRevision((n) => n + 1);
    } catch (err) {
      if (seq !== readSeq.current) return;
      setFailure({ cause: err });
    } finally {
      if (seq === readSeq.current) {
        setLoading(false);
        settle();
      }
    }
  }, [readOrgId, settle]);

  useEffect(() => {
    void fetchMonitors();
  }, [fetchMonitors]);

  const deployedToLabel = (row: MonitorRow) => {
    const count = row.attachmentCount ?? 0;
    if (count === 0) return t('monitoring:list.notDeployed');
    return t('monitoring:list.policiesCount', { count });
  };
  const kindLabel = (row: MonitorRow) => t(/* i18n-dynamic */ `monitoring:kinds.${row.kind}`);
  const severityLabel = (row: MonitorRow) => t(/* i18n-dynamic */ `monitoring:severities.${row.severity}`);
  const orgNames = useMemo(() => new Map((organizations ?? []).map((org) => [org.id, org.name])), [organizations]);

  const supports = useMemo(() => monitorFilterSupports(t), [t]);
  const matches = useCallback(
    (row: MonitorRow, state: Pick<ListQueryState, 'filter' | 'search'>) =>
      matchesMonitor(row, state, [
        row.name,
        kindLabel(row),
        severityLabel(row),
        deployedToLabel(row),
        // The owner as its badge reads.
        row.orgId === null ? t('common:shared.scope.partnerWide') : orgNames.get(row.orgId) ?? t('common:labels.organization'),
        ...(row.builtinKey ? [t('monitoring:list.builtIn')] : []),
      ]),
    // The labels follow the translator.
    [t, i18n.language, orgNames],
  );
  const owners = useMemo(
    () => [...new Set(rows.map((row) => row.orgId))]
      .filter((id): id is string => id !== null && orgNames.has(id))
      .sort((a, b) => orgNames.get(a)!.localeCompare(orgNames.get(b)!)),
    [rows, orgNames],
  );

  const query = useMonitorQuery();
  // Which of the rows the list shows, or undefined when nothing narrows it.
  const isShown = useMemo(() => {
    const { filter, search, unreadableFilter } = query;
    if (unreadableFilter !== undefined || (filter && !supports(filter).ok)) return () => false;
    return filter || search ? (row: MonitorRow) => matches(row, { filter, search }) : undefined;
  }, [query, supports, matches]);
  // A search looks in the owner too, so it waits for the names: without them it would say that nothing matches.
  const lacksNames = useMemo(
    () => query.search !== '' && rows.some((row) => row.orgId !== null && !orgNames.has(row.orgId)),
    [query.search, rows, orgNames],
  );
  const awaitsNames = lacksNames && !namesLoaded && !namesFailed;

  const pageRef = useRef<HTMLDivElement>(null);
  const holdSwitchFocus = useSwitchFocus(pageRef, 'monitors-list', [rows, error, busy], FOCUS_FALLBACKS);
  const handleToggleEnabled = async (row: MonitorRow) => {
    if (!begin(row.id)) return;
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
      if (orgNow.current !== readOrgId) return end(row.id);
      written(row.id);
      // The row goes with the next read: say which one, and why.
      const state = parseListHash(window.location.hash);
      const leaves = matches(row, state) && !matches({ ...row, enabled: !row.enabled }, state);
      showToast({
        type: 'success',
        message: leaves
          ? row.enabled ? t('monitoring:monitorFilters.leftDisabled', { name: row.name }) : t('monitoring:monitorFilters.leftEnabled', { name: row.name })
          : row.enabled ? t('monitoring:list.switchedOff', { name: row.name }) : t('monitoring:list.switchedOn', { name: row.name }),
      });
      void fetchMonitors();
    } catch (err) {
      end(row.id);
      handleActionError(err, t('monitoring:list.errors.toggle'));
    }
  };

  const pressSwitch = (row: MonitorRow) => {
    // Before the question: then the focus is in its dialog.
    holdSwitchFocus(row.id);
    const asked = askedOf(row);
    if (row.enabled && asksBeforeDisable(asked)) askDisable(asked, () => void handleToggleEnabled(row));
    else void handleToggleEnabled(row);
  };

  const renderName = (row: MonitorRow) => (
    <a href={`/alerts/monitors/${encodeURIComponent(row.id)}`} className={ENTITY_LINK_CLASS}>{row.name}</a>
  );

  const [policiesOf, setPoliciesOf] = useState<MonitorRow | null>(null);
  const renderDeployedTo = (row: MonitorRow) => (row.attachmentCount ?? 0) === 0 ? deployedToLabel(row) : (
    <button
      type="button"
      onClick={() => setPoliciesOf(row)}
      aria-haspopup="dialog"
      aria-label={`${deployedToLabel(row)}: ${row.name}`}
      data-testid={`monitors-list-policies-${row.id}`}
      className={`${ENTITY_LINK_CLASS} text-left`}
    >
      {deployedToLabel(row)}
    </button>
  );

  const renderEnabledToggle = (row: MonitorRow) => (
    <Switch
      checked={row.enabled}
      onToggle={() => pressSwitch(row)}
      testId={`monitors-list-enabled-${row.id}`}
      ariaLabel={t('monitoring:list.toggleEnabled', { name: row.name })}
      disabled={busy.has(row.id) || !canWrite || (row.partnerId !== null && !canManagePartnerWide)}
      title={!canWrite
        ? t('monitoring:list.readOnly')
        : row.partnerId !== null && !canManagePartnerWide ? t('monitoring:lifecycleDefaults.readOnly') : undefined}
    />
  );

  const refresh = useCallback(() => void fetchMonitors(), [fetchMonitors]);
  const { actions, element, askDisable, askedOf, refreshAttached } = useMonitorListActions({ rows, refresh, listKey: `${currentOrgId ?? ''}|${view}` });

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
        cell: kindLabel,
        sortKey: 'kind',
        exportValue: kindLabel,
      },
      {
        id: 'severity',
        label: t('monitoring:list.columns.severity'),
        cell: severityLabel,
        sortKey: 'severity',
        exportValue: (row) => SEVERITY_RANK.indexOf(row.severity),
      },
      {
        id: 'deployedTo',
        label: t('monitoring:list.columns.deployedTo'),
        cell: renderDeployedTo,
        sortKey: 'deployedTo',
        exportValue: (row) => row.attachmentCount ?? 0,
      },
      {
        id: 'owner',
        label: t('monitoring:list.columns.owner'),
        cell: (row) => (
          <span className="inline-flex flex-wrap sm:max-w-40 items-center gap-1.5 xl:max-w-72">
            <ScopeBadge
              orgId={row.orgId}
              partnerId={row.partnerId}
              isSystem={false}
              orgName={row.orgId ? orgNames.get(row.orgId) : undefined}
            />
            {row.builtinKey && <BuiltInBadge label={t('monitoring:list.builtIn')} hint={t('monitoring:list.builtInHint')} />}
          </span>
        ),
        card: 'subtitle',
      },
      { id: 'enabled', label: t('monitoring:list.columns.enabled'), cell: renderEnabledToggle },
    ],
    // The cells close over `fetchMonitors`, which follows the organization, the translator and the busy rows,
    // and over `askedOf`, which follows what was attached since the list was read.
    [t, i18n.language, fetchMonitors, orgNames, matches, canWrite, canManagePartnerWide, busy, askedOf],
  );
  const source = useMemo<ListSource<MonitorRow, never>>(
    () => ({ kind: 'static', rows: awaitsNames ? NO_ROWS : rows, loading: loading || awaitsNames, error, onRetry: refresh, supports, matches }),
    [rows, loading, awaitsNames, error, refresh, supports, matches],
  );

  const newMonitor = (testId: string) => (
    <a
      href="/alerts/monitors/new"
      data-testid={testId}
      className="inline-flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
    >
      <Plus className="h-4 w-4" />
      {t('monitoring:list.new')}
    </a>
  );
  const panel = { role: 'tabpanel', id: overflowPanelId(view, VIEW_TAB), 'aria-labelledby': overflowTabId(view, VIEW_TAB) };

  return (
    <div ref={pageRef} className="space-y-6" data-testid="monitors-list-page">
      <AlertsTabStrip currentPath="/alerts/monitors" />
      <TabIntro actions={canWrite && newMonitor('monitors-list-new')}>{t('monitoring:list.description')}</TabIntro>

      <div id="lifecycle">
        <LifecycleDefaultsCard />
      </div>

      <ConversionPendingBanner orgId={readOrgId} onReview={() => showView('needs-conversion')} onConverted={refreshAttached} revision={ledgerRevision} />
      <OverflowTabs
        tabs={[
          { id: 'all', label: t('monitoring:list.views.all'), icon: null },
          { id: 'needs-conversion', label: t('monitoring:list.views.needsConversion'), icon: null },
        ]}
        activeTab={view}
        onTabChange={(id) => showView(id as MonitorsView)}
        ariaLabel={t('monitoring:list.views.ariaLabel')}
        testIdPrefix={VIEW_TAB}
      />
      {view === 'needs-conversion' ? (
        <div {...panel} className="space-y-6" data-testid="monitors-list-needs-conversion">
          <PendingPoliciesList orgId={currentOrgId} revision={ledgerRevision} />
          <div>
            <h2 className="text-sm font-semibold">{t('monitoring:legacy.title')}</h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('monitoring:legacy.description')}</p>
            <div className="mt-2">
              <LegacyRulesTable onConverted={refreshAttached} />
            </div>
          </div>
        </div>
      ) : (
        <div {...panel} className="space-y-6">
          {/* Only after a successful load: a failed read must never read as "nothing deployed". */}
          {can('devices', 'write') && (
            <RecommendedMonitors
              // What was chosen for one organization is not for the next.
              key={currentOrgId ?? 'all'}
              ready={!loading && !error}
              canAttach={canWrite}
              rows={rows}
              isShown={isShown}
              onAttached={refreshAttached}
            />
          )}

          <ObjectList<MonitorRow, never>
            listId="monitors"
            // Four actions, and Delete belongs beside the others.
            bulkInlineCount={4}
            label={t('monitoring:list.title')}
            object={t('common:stateParts.objects.monitors')}
            columns={columns}
            defaultColumns={DEFAULT_COLUMNS}
            source={source}
            getRowId={rowId}
            getRowLabel={rowName}
            actions={actions}
            rowSelection={canWrite}
            toolbar={(list) => (
              // The row's item is this box, so it sizes as the bar does by itself.
              <div className="min-w-0 flex-1 basis-3xl space-y-2">
                <MonitorFilterBar state={{ ...list, listKey: currentOrgId ?? '' }} supports={supports} owners={owners} orgNames={orgNames} />
                {lacksNames && namesFailed && (
                  <p role="status" className="text-xs text-muted-foreground" data-testid="monitors-list-no-org-names">
                    {t('monitoring:monitorFilters.noOrgNames')}
                  </p>
                )}
              </div>
            )}
            states={{
              empty: (
                <EmptyState
                  title={t('monitoring:list.empty')}
                  description={t('monitoring:list.emptyDescription')}
                  testId="monitors-list-empty"
                  action={canWrite && (
                    newMonitor('monitors-list-empty-new')
                  )}
                />
              ),
            }}
            testId="monitors-list"
          />

          {/* #7626: Breeze-raised alerts (patch failures, reboot pending, policy violations) — on/off only. */}
          <BuiltInAlertRules orgId={readOrgId} />
        </div>
      )}

      <ConversionLedger orgId={readOrgId ?? undefined} revision={ledgerRevision} onChanged={() => void fetchMonitors()} />

      {policiesOf && <MonitorPoliciesDialog monitor={policiesOf} onClose={() => setPoliciesOf(null)} />}
      {element}
    </div>
  );
}
