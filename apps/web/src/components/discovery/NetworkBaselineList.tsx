import '@/lib/i18n';
import { useMemo } from 'react';
import { ArrowRight } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { EntityLink } from '../shared/EntityLink';
import { SearchBox } from '../shared/filter/SearchBox';
import HashLink from '../shared/HashLink';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { RowActions } from '../shared/list/RowActions';
import { EmptyState, MissingValue, type LoadError } from '../shared/states';
import { formatDiscoveryHash } from './discoveryHash';
import { flatFilterSupports } from './discoveryListFilter';
import { formatDateTime, type NetworkBaseline } from './networkTypes';

interface NetworkBaselineListProps {
  baselines: NetworkBaseline[];
  /** The server has more than these. */
  cut: boolean;
  loading: boolean;
  /** Reading the rows again failed: they may be old. */
  staleError: LoadError | null;
  onRetry: () => unknown;
  /** Which organization and site are listed: another one starts at its first page. */
  listKey: string;
  siteNames: ReadonlyMap<string, string>;
  /** The site of the page, which "Changes" keeps. */
  currentSiteId: string | null;
  timezone?: string;
  /** The role may change baselines. */
  mayManage: boolean;
  /** The server refused a change all the same: the actions stay, off. */
  refused: boolean;
  onRunNow: (baseline: NetworkBaseline) => void | Promise<void>;
  onEdit: (baseline: NetworkBaseline) => void;
  onDelete: (baseline: NetworkBaseline) => void;
}

const DEFAULT_COLUMNS = ['subnet', 'schedule', 'knownDevices', 'site', 'lastScan'];

function alertNames(baseline: NetworkBaseline, t: TFunction): string {
  const { newDevice, disappeared, changed, rogueDevice } = baseline.alertSettings;
  const names = [
    newDevice && t('discovery:networkBaselinesPanel.alertNames.new'),
    disappeared && t('discovery:networkBaselinesPanel.alertNames.gone'),
    changed && t('discovery:networkBaselinesPanel.alertNames.changed'),
    rogueDevice && t('discovery:networkBaselinesPanel.alertNames.rogue'),
  ].filter(Boolean);
  return names.length > 0 ? names.join(', ') : t('common:labels.none');
}

function columnsOf(t: TFunction, siteNames: ReadonlyMap<string, string>, timezone: string | undefined): ListColumn<NetworkBaseline>[] {
  return [
    {
      id: 'subnet', sortKey: 'subnet', label: t('discovery:networkBaselinesPanel.columns.subnet'), locked: true, card: 'title',
      exportValue: (baseline) => baseline.subnet,
      cell: (baseline) => (
        <>
          <div className="font-mono text-sm">{baseline.subnet}</div>
          <div className="text-xs font-normal text-muted-foreground">
            {t('discovery:networkBaselinesPanel.alertsSummary', { alerts: alertNames(baseline, t) })}
          </div>
        </>
      ),
    },
    // The schedule and the count before the rest: the actions cover the end of the row beside the form.
    {
      id: 'schedule', sortKey: 'schedule', label: t('discovery:networkBaselinesPanel.columns.schedule'),
      // By how often it scans; a paused one has no interval.
      exportValue: (baseline) => (baseline.scanSchedule.enabled ? baseline.scanSchedule.intervalHours : null),
      cell: (baseline) => (
        <>
          <div>
            {baseline.scanSchedule.enabled
              ? t('discovery:networkBaselinesPanel.everyHoursShort', { count: baseline.scanSchedule.intervalHours })
              : t('discovery:networkBaselinesPanel.paused')}
          </div>
          {/* A paused or held schedule starts nothing, whatever time it was armed for. */}
          {baseline.scanSchedule.enabled && !baseline.scheduleBlockedReason && baseline.scanSchedule.nextScanAt && (
            <div className="text-xs text-muted-foreground">
              {t('discovery:networkBaselinesPanel.next', { time: formatDateTime(baseline.scanSchedule.nextScanAt, timezone) })}
            </div>
          )}
          {/* A schedule whose arming authority no longer resolves is held, not silently running. Re-saving it
              through Edit re-arms it under the current user's authority. */}
          {baseline.scheduleBlockedReason && (
            <div className="mt-1 text-xs font-medium text-warning-ink" data-testid={`baseline-schedule-blocked-${baseline.id}`}>
              {t('discovery:networkBaselinesPanel.scheduleBlocked')}
            </div>
          )}
        </>
      ),
    },
    {
      id: 'knownDevices', sortKey: 'knownDevices', label: t('discovery:networkBaselinesPanel.columns.knownDevices'),
      exportValue: (baseline) => baseline.knownDevices.length,
      cell: (baseline) => baseline.knownDevices.length,
    },
    {
      id: 'site', sortKey: 'site', label: t('common:labels.site'),
      // A name that the person may not see stays away, and so does the link: its address is the id.
      exportValue: (baseline) => siteNames.get(baseline.siteId) ?? t('common:filters.value.unknownSite'),
      cell: (baseline) => {
        const name = siteNames.get(baseline.siteId);
        return name
          ? <div className="sm:max-w-48"><EntityLink kind="site" id={baseline.siteId} name={name} /></div>
          : <span className="text-muted-foreground">{t('common:filters.value.unknownSite')}</span>;
      },
    },
    {
      id: 'lastScan', sortKey: 'lastScan', label: t('discovery:networkBaselinesPanel.columns.lastScan'),
      exportValue: (baseline) => baseline.lastScanAt,
      cell: (baseline) => (baseline.lastScanAt ? formatDateTime(baseline.lastScanAt, timezone) : <MissingValue reason="notApplicable" />),
    },
  ];
}

/** The baselines that are loaded, with the way to the changes of each. */
export default function NetworkBaselineList({
  baselines, cut, loading, staleError, onRetry, listKey, siteNames, currentSiteId, timezone, mayManage, refused, onRunNow, onEdit, onDelete,
}: NetworkBaselineListProps) {
  const { t } = useTranslation(['discovery', 'common']);
  const supports = useMemo(() => flatFilterSupports({}, t('discovery:networkBaselinesPanel.filterNotHere')), [t]);
  const columns = useMemo(() => {
    const all = columnsOf(t, siteNames, timezone);
    // An order of a part would put the wrong baseline first.
    return cut ? all.map((column) => ({ ...column, sortKey: undefined, sortDisabledReason: t('discovery:networkBaselinesPanel.sortNeedsAll') })) : all;
  }, [t, siteNames, timezone, cut]);

  const actions = (mayManage ? [
    { id: 'run', label: t('discovery:networkBaselinesPanel.actions.runNow'), act: onRunNow },
    { id: 'edit', label: t('common:actions.edit'), act: onEdit },
    { id: 'delete', label: t('common:actions.delete'), act: onDelete, confirm: 'destructive' },
  ] as const : []).map(({ act, ...action }): ObjectAction<NetworkBaseline, never> => ({
    ...action,
    appliesTo: () => (refused ? { reason: t('discovery:networkBaselinesPanel.switchedOff') } : true),
    surfaces: ['row'],
    run: async (targets) => {
      const baseline = targets.mode === 'ids' ? baselines.find(({ id }) => id === targets.ids[0]) : undefined;
      if (baseline) await act(baseline);
    },
  }));

  return (
    <ObjectList<NetworkBaseline, never>
      listId="network-baselines"
      hashPrefix="baselines"
      label={t('discovery:networkBaselinesPanel.title')}
      object={t('discovery:networkBaselinesPanel.object')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={{
        kind: 'static', rows: baselines, whole: !cut, supports, loading, staleError, onRetry,
        matches: (baseline, { search }) => {
          const needle = search.trim().toLowerCase();
          return needle === '' || [baseline.subnet, siteNames.get(baseline.siteId) ?? ''].some((text) => text.toLowerCase().includes(needle));
        },
      }}
      sourceKey={listKey}
      sortAllowed={() => !cut}
      getRowId={(baseline) => baseline.id}
      getRowLabel={(baseline) => baseline.subnet}
      rowSelection={false}
      renderRowActions={(baseline) => (
        <div className="flex items-center justify-end gap-1">
          <HashLink
            hash={formatDiscoveryHash({ tab: 'changes', siteId: currentSiteId, filters: { baseline: baseline.id } })}
            className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted"
            title={t('discovery:networkBaselinesPanel.actions.viewChanges')}
          >
            {t('discovery:networkBaselinesPanel.actions.changes')}
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </HashLink>
          <RowActions row={baseline} rowId={baseline.id} rowLabel={baseline.subnet} actions={actions} permits={() => true} testId="network-baselines" />
        </div>
      )}
      toolbar={(api) => (
        <div className="w-full space-y-2">
          <div className="flex h-10 w-full items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:w-80">
            <SearchBox
              value={api.search}
              onChange={api.setSearch}
              wait={false}
              scope={t('discovery:networkBaselinesPanel.search')}
              testId="network-baselines-search"
            />
          </div>
          {cut && <p className="text-xs text-muted-foreground" data-testid="network-baselines-cut">{t('discovery:networkBaselinesPanel.listIsCut')}</p>}
        </div>
      )}
      states={{
        empty: <EmptyState title={t('discovery:networkBaselinesPanel.empty')} testId="network-baselines-empty" />,
        noMatch: cut
          ? <EmptyState title={t('discovery:networkBaselinesPanel.noLoadedMatch')} description={t('discovery:networkBaselinesPanel.listIsCut')} testId="network-baselines-no-match" />
          : undefined,
      }}
      testId="network-baselines"
    />
  );
}
