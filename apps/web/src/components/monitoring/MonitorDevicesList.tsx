/**
 * The devices a monitor covers, on the shared device list (#14958): the state
 * of the monitor on each as columns, the shared filter bar, and every action of
 * the Devices list in the row menu and for ticked rows. The rows come from
 * `GET /monitor-definitions/:id/devices`, which gives all of them at once; a
 * device's own status, OS and site come from the device options. A device that
 * those do not know is listed apart, without a tick and without device actions.
 */
import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { History, RotateCcw } from 'lucide-react';
import { formatTimeAgo } from '@/lib/formatTime';
import { formatNumber } from '@/lib/i18n/format';
import { ENABLE_ENDPOINT_MESSAGING } from '../../lib/featureFlags';
import { usePermissions } from '../../lib/permissions';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { useOrgStore } from '../../stores/orgStore';
import { FixedRowsDeviceList } from '../devices/FixedRowsDeviceList';
import { DeviceListView } from '../devices/list/DeviceListView';
import type { DeviceAction } from '../devices/list/deviceActions';
import { useFixedRowFacts } from '../devices/useFixedRowFacts';
import { useListDeviceActions } from '../devices/useListDeviceActions';
import { EntityLink } from '../shared/EntityLink';
import ReadFailed from '../shared/ReadFailed';
import { FilterBar } from '../shared/filter/FilterBar';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import type { ListColumn } from '../shared/list/types';
import { LoadingState } from '../shared/states/LoadingState';
import { MissingValue } from '../shared/states/MissingValue';
import { NoMatchState } from '../shared/states/NoMatchState';
import { MAX_COVERED_DEVICES, type MonitorActivityRow } from './MonitorActivityTab';
import {
  deviceFilterField, matchesCoveredDevice, monitorDeviceFilterFields, monitorDeviceFilterSupports, monitorDeviceQuickFilters, type CoveredDevice,
} from './monitorDeviceFilter';
import { monitorDeviceRow } from './monitorDeviceRow';
import { useSiteOrganizations } from './useSiteOrganizations';

const TEST_ID = 'monitor-devices-list';
const EDITOR_TABS = ['settings', 'activity'];

const STATE_STYLES: Record<MonitorActivityRow['lastState'], string> = {
  ok: 'bg-success/15 text-success border-success/30',
  breach: 'bg-destructive/15 text-destructive border-destructive/30',
  unknown: 'bg-muted text-muted-foreground border-border',
};
const NONE = <MissingValue reason="none" />;
const PILL = 'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium';

export interface MonitorDevicesListProps {
  monitorId: string;
  devices: MonitorActivityRow[];
  /** There are devices that the server did not look at: the monitor may cover more. */
  hasMore: boolean;
  /** The organization of the monitor; null for one that is for every organization. */
  orgId: string | null;
  recurrenceThreshold?: number | null;
  onShowEpisodes(device: MonitorActivityRow): void;
  onReset(device: MonitorActivityRow): void;
}

/** In breach first, then by name. */
const byUrgency = (a: MonitorActivityRow, b: MonitorActivityRow) =>
  Number(b.lastState === 'breach') - Number(a.lastState === 'breach') || a.deviceName.localeCompare(b.deviceName);

export default function MonitorDevicesList({ monitorId, devices, hasMore, orgId, recurrenceThreshold, onShowEpisodes, onReset }: MonitorDevicesListProps) {
  const { t } = useTranslation(['monitoring', 'devices', 'common']);
  const { can } = usePermissions();
  const mayReadDevices = can('devices', 'read');
  const ids = useMemo(() => devices.map((device) => device.deviceId), [devices]);
  const facts = useFixedRowFacts(ids, mayReadDevices);
  const withFacts = mayReadDevices && facts.options.length > 0;
  // Only then is a device without an answer one that the server does not know.
  const factsSettled = facts.settled;
  const organizations = useOrgStore((s) => s.organizations);
  const organizationsSettled = useOrgStore((s) => s.organizationsLoaded || s.organizationsFailure !== null);
  const orgNames = useMemo(() => new Map(organizations.map(({ id, name }) => [id, name])), [organizations]);
  // The server says whose device each is. By way of the sites only for an older one, or for a name that is missing here.
  const ownersGiven = useMemo(() => devices.every((device) => device.orgId), [devices]);
  const nameMissing = organizationsSettled && devices.some((device) => device.orgId && !orgNames.has(device.orgId));
  const owners = useSiteOrganizations(orgId === null && withFacts && (!ownersGiven || nameMissing));
  const showsOwner = orgId === null && (ownersGiven || owners.wanted);

  const covered = useMemo<CoveredDevice[]>(() => {
    const byId = new Map(facts.options.map((option) => [option.id, option]));
    return [...devices].sort(byUrgency).map((state) => {
      const option = byId.get(state.deviceId);
      const bySite = owners.bySite.get(option?.siteId ?? '');
      const own = state.orgId
        ? { orgId: state.orgId, orgName: orgNames.get(state.orgId) ?? (bySite?.orgId === state.orgId ? bySite.orgName : '') }
        : bySite;
      const owner = orgId ? { orgId, orgName: '' } : own;
      return { state, known: option !== undefined, row: monitorDeviceRow(state, option, owner) };
    });
  }, [devices, facts.options, orgId, owners.bySite, orgNames]);

  const supports = useMemo(() => monitorDeviceFilterSupports(t, withFacts), [t, withFacts]);
  const filter = useListFilterHash({ hashPrefix: 'devices', knownTabs: EDITOR_TABS, supports });
  const fields = useMemo(
    () => monitorDeviceFilterFields(t).flatMap((field) => deviceFilterField(t, field, covered, filter.filter, withFacts)),
    [t, covered, filter.filter, withFacts],
  );
  const quickFilters = useMemo(() => monitorDeviceQuickFilters(t), [t]);
  const [shown, unavailable] = useMemo(() => {
    const matching = covered.filter((device) => matchesCoveredDevice(device, filter.held ? null : filter.filter, filter.search));
    const rowsOf = (wanted: CoveredDevice[]) => wanted.map(({ row }) => row);
    return factsSettled
      ? [rowsOf(matching.filter(({ known }) => known)), rowsOf(matching.filter(({ known }) => !known))]
      : [rowsOf(matching), []];
  }, [covered, filter.held, filter.filter, filter.search, factsSettled]);

  const stateOf = useMemo(() => new Map(devices.map((device) => [device.deviceId, device])), [devices]);
  const extraColumns = useMemo<ListColumn<DeviceRow>[]>(() => {
    const column = (id: string, label: string, cell: (state: MonitorActivityRow) => ReactNode, card: ListColumn<DeviceRow>['card'] = 'field') => ({
      id: `monitor.${id}`, label, card, defaultVisible: true,
      cell: (row: DeviceRow) => {
        const state = stateOf.get(row.id);
        return state ? cell(state) : null;
      },
    });
    return [
      column('state', t('monitoring:activity.columns.state'), (state) => (
        <span className="inline-flex flex-wrap items-center gap-1.5" data-testid={`monitor-activity-state-${state.deviceId}`}>
          <span className={`${PILL} ${STATE_STYLES[state.lastState]}`}>{t(/* i18n-dynamic */ `monitoring:activity.state.${state.lastState}`)}</span>
          {!state.enabled && <span className="text-xs text-muted-foreground">{t('monitoring:monitorFilters.disabled')}</span>}
        </span>
      ), 'subtitle'),
      column('openSince', t('monitoring:activity.columns.openSince'), (state) => (
        <span data-testid={`monitor-activity-open-since-${state.deviceId}`}>{state.openSince ? formatTimeAgo(state.openSince) : NONE}</span>
      )),
      column('episodes', t('monitoring:activity.columns.episodesInWindow'), (state) => (
        <span data-testid={`monitor-activity-episodes-count-${state.deviceId}`} className="tabular-nums">
          {recurrenceThreshold ? `${formatNumber(state.episodesInWindow)} / ${formatNumber(recurrenceThreshold)}` : formatNumber(state.episodesInWindow)}
        </span>
      )),
      column('escalated', t('monitoring:activity.columns.escalated'), (state) => (state.escalatedAt === null ? NONE : (
        <span data-testid={`monitor-activity-escalated-${state.deviceId}`} className={`${PILL} border-warning/30 bg-warning/15 text-warning`}>
          {t('monitoring:activity.columns.escalated')}
        </span>
      ))),
      column('responses', t('monitoring:activity.columns.responses'), (state) => (state.responsesPaused
        ? <span data-testid={`monitor-activity-paused-${state.deviceId}`} className="text-xs text-warning">{t('monitoring:activity.responses.paused')}</span>
        : <span className="text-xs text-muted-foreground">{t('monitoring:activity.responses.active')}</span>)),
      column('source', t('monitoring:devices.columns.source'), (state) => (state.sourcePolicyId
        ? <EntityLink kind="policy" id={state.sourcePolicyId} name={t('monitoring:devices.openPolicy')} />
        : NONE)),
    ];
  }, [t, stateOf, recurrenceThreshold]);
  const defaultColumns = useMemo(
    () => {
      const [state, ...rest] = extraColumns.map((column) => column.id);
      if (!withFacts) return ['hostname', state!, ...rest];
      // The two states side by side: further right the action of the row lies over the device's own.
      return ['hostname', state!, 'status', ...rest, 'os', ...(showsOwner ? ['organization'] : []), 'site'];
    },
    [extraColumns, withFacts, showsOwner],
  );
  const unavailableColumns = useMemo<ListColumn<DeviceRow>[]>(() => [
    {
      id: 'monitor.unavailable', label: t('devices:deviceList.tableColumns.status'), card: 'subtitle', defaultVisible: true,
      cell: () => <span className="text-xs text-muted-foreground">{t('monitoring:devices.unavailable')}</span>,
    },
    ...extraColumns,
  ], [t, extraColumns]);
  const unavailableDefaults = useMemo(() => ['hostname', ...unavailableColumns.map((column) => column.id)], [unavailableColumns]);

  const pageActions = useMemo<DeviceAction[]>(() => {
    const one = (run: (device: MonitorActivityRow) => void): DeviceAction['run'] => async (targets) => {
      const device = targets.mode === 'ids' ? stateOf.get(targets.ids[0]!.replace(/^agent:/, '')) : undefined;
      if (device) run(device);
    };
    return [
      {
        id: 'monitor-episodes', label: t('monitoring:activity.episodes.show'), icon: History, primary: true,
        appliesTo: () => true, surfaces: ['row'], run: one(onShowEpisodes),
      },
      {
        id: 'monitor-reset', label: t('monitoring:activity.reset.button'), icon: RotateCcw, permission: 'alerts:write',
        appliesTo: () => true, visibleFor: (row) => stateOf.get(row.id)?.escalatedAt != null, surfaces: ['row'], run: one(onReset),
      },
    ];
  }, [t, stateOf, onShowEpisodes, onReset]);

  const context = useMemo<DeviceListContext>(() => (orgId ? { scope: 'org', orgId } : { scope: 'all' }), [orgId]);
  // Software is deployed in the organization of the header. Under another one the list counts
  // as one of every organization, which offers no deployment; its rows are fixed, so nothing else changes.
  const headerOrgId = useOrgStore((s) => s.currentOrgId);
  const hostContext = useMemo<DeviceListContext>(
    () => (headerOrgId !== null && headerOrgId !== orgId ? { scope: 'all' } : context),
    [headerOrgId, orgId, context],
  );
  const { handlers, dialogs } = useListDeviceActions({ context, scopeKey: monitorId });
  // Every action of the Devices list needs the device's state and whose it is. Over all
  // devices, not those that match: a filter must not change what a row offers.
  const everyAction = factsSettled && covered.every(({ known, row }) => !known || row.orgId !== '');
  // Software goes to devices of one organization: not offered while it is not known whose they are.
  const offered = useMemo(() => (factsSettled ? { ...handlers, 'deploy-software': undefined } : {}), [factsSettled, handlers]);

  // The filter of a link may need the facts: nothing is drawn, or refused, before they are there.
  if (facts.loading || !filter.ready) return <LoadingState layout="rows" label={t('monitoring:devices.title')} testId={`${TEST_ID}-loading`} />;

  const list = {
    listId: 'monitor-devices',
    hashPrefix: 'devices-list',
    label: t('monitoring:devices.title'),
    extraColumns,
    defaultColumns,
    pageActions,
    emptyState: <NoMatchState object={t('common:stateParts.objects.devices')} onClearFilters={filter.clearFilters} variant="plain" testId="monitor-devices-no-match" />,
    testId: TEST_ID,
  };
  return (
    <div className="space-y-3">
      {facts.failed && (
        <ReadFailed
          variant="warning"
          message={factsSettled ? t('common:stateParts.error.refreshFailed') : t('monitoring:activity.factsFailed')}
          onRetry={facts.retry}
          testId="monitor-devices-facts-failed"
          retryTestId="monitor-devices-facts-retry"
        />
      )}
      {owners.failed && (
        <ReadFailed
          variant="warning"
          message={t('monitoring:activity.orgsFailed')}
          onRetry={owners.retry}
          retrying={owners.loading}
          testId="monitor-devices-orgs-failed"
          retryTestId="monitor-devices-orgs-retry"
        />
      )}
      {hasMore && (
        <p className="text-sm text-muted-foreground" data-testid="monitor-devices-limit">
          {t('monitoring:devices.limit', { formatted: formatNumber(MAX_COVERED_DEVICES) })}
        </p>
      )}
      <FilterBar
        state={{ ...filter, listKey: monitorId }}
        fields={fields}
        quickFilters={quickFilters}
        supports={supports}
        // The rows are here already: the list follows each key.
        search={{ scope: t('monitoring:activity.filters.search'), wait: false }}
        testId="monitor-devices-filter"
      />
      {filter.held && <UnreadableFilterState onClear={filter.clearFilters} testId="monitor-devices-held" />}
      {!filter.held && (shown.length > 0 || unavailable.length === 0) && (everyAction ? (
        <FixedRowsDeviceList context={hostContext} rows={shown} list={list} onDevicesChanged={facts.retry} />
      ) : (
        <DeviceListView
          {...list}
          // A ticked row keeps the organization it had then: start anew when those are read again.
          key={!ownersGiven && owners.failed ? 'owners-failed' : 'owners'}
          context={context}
          staticRows={shown}
          handlers={offered}
          rowSelection={factsSettled && (ownersGiven || !(owners.loading && !owners.known))}
          messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        />
      ))}
      {!filter.held && unavailable.length > 0 && (
        <section className="space-y-2" aria-labelledby="monitor-devices-unavailable" data-testid="monitor-devices-unavailable">
          <h3 id="monitor-devices-unavailable" className="text-sm font-semibold">
            {t('monitoring:devices.unavailableTitle', { formatted: formatNumber(unavailable.length) })}
          </h3>
          <p className="text-sm text-muted-foreground">{t('monitoring:devices.unavailableHint')}</p>
          <DeviceListView
            listId="monitor-devices-unavailable"
            hashPrefix="devices-unavailable"
            label={t('monitoring:devices.unavailable')}
            context={context}
            staticRows={unavailable}
            extraColumns={unavailableColumns}
            defaultColumns={unavailableDefaults}
            handlers={{}}
            messagingEnabled={false}
            rowSelection={false}
            pageActions={pageActions}
            testId={`${TEST_ID}-unavailable`}
          />
        </section>
      )}
      {dialogs}
    </div>
  );
}
