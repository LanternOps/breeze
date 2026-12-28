/**
 * The devices a monitor covers, on the shared device list (#14958): the state
 * of the monitor on each as columns, the shared filter bar, and the actions of
 * a device in the row menu and for ticked rows. The rows come from
 * `GET /monitor-definitions/:id/devices`, which gives all of them at once; a
 * device's own status, OS and site come from the device options.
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
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceListView } from '../devices/list/DeviceListView';
import type { DeviceAction } from '../devices/list/deviceActions';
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
import type { MonitorActivityRow } from './MonitorActivityTab';
import {
  deviceFilterField, matchesCoveredDevice, monitorDeviceFilterFields, monitorDeviceFilterSupports, monitorDeviceQuickFilters, type CoveredDevice,
} from './monitorDeviceFilter';
import { monitorDeviceRow } from './monitorDeviceRow';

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
  /** The organization of the monitor; null for one that is for every organization. */
  orgId: string | null;
  recurrenceThreshold?: number | null;
  onShowEpisodes(device: MonitorActivityRow): void;
  onReset(device: MonitorActivityRow): void;
}

/** In breach first, then by name. */
const byUrgency = (a: MonitorActivityRow, b: MonitorActivityRow) =>
  Number(b.lastState === 'breach') - Number(a.lastState === 'breach') || a.deviceName.localeCompare(b.deviceName);

export default function MonitorDevicesList({ monitorId, devices, orgId, recurrenceThreshold, onShowEpisodes, onReset }: MonitorDevicesListProps) {
  const { t } = useTranslation(['monitoring', 'devices', 'common']);
  const { can } = usePermissions();
  const mayReadDevices = can('devices', 'read');
  const ids = useMemo(() => devices.map((device) => device.deviceId), [devices]);
  // By id and in every organization: the monitor says which devices these are, not the header.
  const facts = useDeviceOptions({ includeIds: ids, limit: 1, allOrgs: true, enabled: mayReadDevices });
  const factsPending = mayReadDevices && facts.state === 'loading';
  const withFacts = mayReadDevices && facts.options.length > 0;

  const covered = useMemo<CoveredDevice[]>(() => {
    const byId = new Map(facts.options.map((option) => [option.id, option]));
    return [...devices].sort(byUrgency).map((state) => ({ state, row: monitorDeviceRow(state, byId.get(state.deviceId), orgId) }));
  }, [devices, facts.options, orgId]);

  const supports = useMemo(() => monitorDeviceFilterSupports(t, withFacts), [t, withFacts]);
  const filter = useListFilterHash({ hashPrefix: 'devices', knownTabs: EDITOR_TABS, supports });
  const fields = useMemo(
    () => monitorDeviceFilterFields(t).flatMap((field) => deviceFilterField(t, field, covered, filter.filter, withFacts)),
    [t, covered, filter.filter, withFacts],
  );
  const quickFilters = useMemo(() => monitorDeviceQuickFilters(t), [t]);
  const shown = useMemo(
    () => covered.filter((device) => matchesCoveredDevice(device, filter.held ? null : filter.filter, filter.search)).map(({ row }) => row),
    [covered, filter.held, filter.filter, filter.search],
  );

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
    () => ['hostname', ...extraColumns.map((column) => column.id), ...(withFacts ? ['status', 'os', 'site'] : [])],
    [extraColumns, withFacts],
  );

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
  const { handlers, dialogs } = useListDeviceActions({ context, scopeKey: monitorId });

  // The filter of a link may need the facts: nothing is drawn, or refused, before they are there.
  if (factsPending || !filter.ready) return <LoadingState layout="rows" label={t('monitoring:devices.title')} testId={`${TEST_ID}-loading`} />;

  return (
    <div className="space-y-3">
      {mayReadDevices && facts.state === 'error' && (
        <ReadFailed
          variant="warning"
          message={t('monitoring:activity.factsFailed')}
          onRetry={facts.retry}
          testId="monitor-devices-facts-failed"
          retryTestId="monitor-devices-facts-retry"
        />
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
      {filter.held ? <UnreadableFilterState onClear={filter.clearFilters} testId="monitor-devices-held" /> : (
        <DeviceListView
          listId="monitor-devices"
          hashPrefix="devices-list"
          label={t('monitoring:devices.title')}
          context={context}
          staticRows={shown}
          extraColumns={extraColumns}
          defaultColumns={defaultColumns}
          handlers={handlers}
          pageActions={pageActions}
          messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
          emptyState={<NoMatchState object={t('common:stateParts.objects.devices')} onClearFilters={filter.clearFilters} variant="plain" testId="monitor-devices-no-match" />}
          testId={TEST_ID}
        />
      )}
      {dialogs}
    </div>
  );
}
