import '@/lib/i18n';
import { useMemo, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { formatHeldDateTime } from '@/lib/filterDateTime';
import { CHIP_TONE } from '../shared/chipTones';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar, type QuickFilter } from '../shared/filter';
import type { FilterSupports } from '../shared/filter/types';
import type { ListFilterHashState } from '../shared/filter/useListFilterHash';
import { FilterSelect } from '../shared/FilterSelect';
import { DeviceCell, ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { MissingValue, type LoadError } from '../shared/states';
import { ACKNOWLEDGED, CHANGES_PREFIX, CHANGE_STATES, UNACKNOWLEDGED, changesBarState, withAnyState, type AskedChanges } from './networkChangeFilter';
import { NETWORK_EVENT_TYPES, eventTypeConfig, formatDateTime, type NetworkChangeEvent } from './networkTypes';
import { missingProfileName, type ProfileNamesState } from './profileNames';
import type { ChangeProfile } from './useNetworkChanges';

interface NetworkChangeListProps {
  changes: NetworkChangeEvent[];
  /** The server has more than these. */
  more: boolean;
  /** How many are loaded, of how many; null while nothing is. */
  countText: string | null;
  loading: boolean;
  /** Nothing could be read. */
  error: LoadError | null;
  errorState: ReactNode;
  onRetry: () => void;
  /** The rows are still those of the former filter: to be looked at only. */
  outdated: boolean;
  /** Which organization and site are listed: another one starts at its first page. */
  listKey: string;
  filterState: ListFilterHashState;
  supports: FilterSupports;
  asked: AskedChanges;
  onClearFilters: () => void;
  siteId: string | null;
  siteOptions: ReadonlyArray<{ id: string; name: string }>;
  onSite: (siteId: string | null) => void;
  profiles: readonly ChangeProfile[];
  profileNamesState: ProfileNamesState;
  devices: ReadonlyMap<string, { name: string; hostname: string | null }>;
  timezone?: string;
  mayAcknowledge: boolean;
  mayLink: boolean;
  /** Why the server takes no acknowledgement, or no link, from this person after all. */
  acknowledgeOff?: string;
  linkOff?: string;
  onDetails: (change: NetworkChangeEvent) => void;
  onAcknowledge: (change: NetworkChangeEvent) => Promise<void>;
  onLink: (change: NetworkChangeEvent) => void;
  onAcknowledgeTicked: (ids: string[]) => void;
  empty: ReactNode;
}

const DEFAULT_COLUMNS = ['event', 'profile', 'detected', 'status', 'linkedDevice'];
const LIST = 'network-changes';
const CHIP = 'inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium';
const STARTS_WITH = [UNACKNOWLEDGED];
const typeIs = (type: string): FilterCondition => ({ field: 'type', operator: 'equals', value: type });

const nameOf = (change: NetworkChangeEvent): string => change.hostname || change.ipAddress;

const typeLabels = (t: TFunction): Record<string, string> =>
  Object.fromEntries(NETWORK_EVENT_TYPES.map((type) => [type, t(/* i18n-dynamic */ `discovery:networkEvents.type.${type}`)]));

function columnsOf(t: TFunction, profileName: (id: string) => string, devices: NetworkChangeListProps['devices'], timezone: string | undefined): ListColumn<NetworkChangeEvent>[] {
  const types = typeLabels(t);
  return [
    {
      id: 'event', label: t('discovery:networkChangesPanel.columns.event'), locked: true, card: 'title',
      exportValue: nameOf,
      cell: (change) => (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`${CHIP} ${eventTypeConfig[change.eventType].color}`}>{types[change.eventType]}</span>
            <span className="font-mono text-sm font-normal">
              {/* The name is the link; an asset without one is opened by its address. */}
              {change.assetId && !change.hostname
                ? <EntityLink kind="networkDevice" id={change.assetId} name={change.ipAddress} />
                : change.ipAddress}
            </span>
          </div>
          <div className="mt-1 text-xs font-normal text-muted-foreground">
            {change.assetId && change.hostname
              ? <EntityLink kind="networkDevice" id={change.assetId} name={change.hostname} tone="muted" />
              : (change.hostname || t('discovery:networkChangesPanel.unknownHost'))} • {change.macAddress ?? t('discovery:networkChangesPanel.noMac')}
          </div>
        </>
      ),
    },
    {
      id: 'profile', label: t('discovery:networkChangesPanel.fields.profile'),
      exportValue: (change) => (change.profileId ? profileName(change.profileId) : null),
      cell: (change) => (change.profileId ? profileName(change.profileId) : <MissingValue reason="unknown" />),
    },
    {
      id: 'detected', label: t('discovery:networkChangesPanel.columns.detected'),
      exportValue: (change) => change.detectedAt,
      cell: (change) => formatDateTime(change.detectedAt, timezone),
    },
    {
      id: 'status', label: t('common:labels.status'),
      exportValue: (change) => stateLabels(t)[change.acknowledged ? 'acknowledged' : 'unacknowledged'],
      cell: (change) => (
        <span className={`${CHIP} ${change.acknowledged ? CHIP_TONE.success : CHIP_TONE.warning}`}>
          {stateLabels(t)[change.acknowledged ? 'acknowledged' : 'unacknowledged']}
        </span>
      ),
    },
    {
      id: 'linkedDevice', label: t('discovery:networkChangesPanel.columns.linkedDevice'),
      exportValue: (change) => (change.linkedDeviceId ? devices.get(change.linkedDeviceId)?.name ?? change.linkedDeviceId : null),
      cell: ({ linkedDeviceId: id }) => (id
        ? <DeviceCell device={{ id, name: devices.get(id)?.name ?? id, hostname: devices.get(id)?.hostname ?? undefined }} showOrg={false} />
        : t('discovery:networkChangesPanel.notLinked')),
    },
  ];
}

const stateLabels = (t: TFunction): Record<(typeof CHANGE_STATES)[number], string> => ({
  unacknowledged: t('discovery:networkChangesPanel.status.unacknowledged'),
  acknowledged: t('discovery:networkChangesPanel.status.acknowledged'),
  all: t('common:labels.all'),
});

/** The network changes that are loaded, newest first as the server gives them. */
export default function NetworkChangeList({
  changes, more, countText, loading, error, errorState, onRetry, outdated, listKey, filterState, supports, asked, onClearFilters,
  siteId, siteOptions, onSite, profiles, profileNamesState, devices, timezone, mayAcknowledge, mayLink, acknowledgeOff, linkOff,
  onDetails, onAcknowledge, onLink, onAcknowledgeTicked, empty,
}: NetworkChangeListProps) {
  const { t } = useTranslation(['discovery', 'common']);

  const columns = useMemo(() => {
    const names = new Map(profiles.map(({ id, name }) => [id, name]));
    return columnsOf(t, (id) => names.get(id) ?? missingProfileName(profileNamesState, t), devices, timezone);
  }, [t, profiles, profileNamesState, devices, timezone]);

  const baselineSubnet = asked.baseline === null ? null : changes.find(({ baselineId }) => baselineId === asked.baseline)?.baselineSubnet ?? null;
  const fields = useMemo<FilterFieldDefinition[]>(() => {
    const own = { category: 'networkChange', categoryLabel: t('discovery:networkChangesPanel.title'), type: 'enum', operators: ['equals'] } satisfies Partial<FilterFieldDefinition>;
    const names: Record<string, string> = {
      ...(asked.profile === null ? {} : { [asked.profile]: missingProfileName(profileNamesState, t) }),
      ...Object.fromEntries(profiles.map(({ id, name }) => [id, name])),
    };
    return [
      { ...own, key: 'state', label: t('common:labels.status'), enumValues: [...CHANGE_STATES], enumLabels: stateLabels(t) },
      { ...own, key: 'type', label: t('discovery:networkChangesPanel.fields.eventType'), enumValues: [...NETWORK_EVENT_TYPES], enumLabels: typeLabels(t) },
      { ...own, key: 'profile', label: t('discovery:networkChangesPanel.fields.profile'), enumValues: Object.keys(names), enumLabels: names },
      { ...own, key: 'since', label: t('discovery:networkChangesPanel.fields.since'), type: 'datetime', operators: ['greaterThanOrEquals'] },
      {
        // Opened from a baseline, never chosen here. Its changes name its subnet; the address holds only the id.
        ...own, key: 'baseline', label: t('discovery:networkChangesPanel.fields.baseline'),
        enumValues: asked.baseline === null ? [] : [asked.baseline],
        enumLabels: asked.baseline === null ? {} : { [asked.baseline]: baselineSubnet ?? t('common:states.unknown') },
      },
    ];
  }, [t, profiles, profileNamesState, asked.profile, asked.baseline, baselineSubnet]);
  const quickFilters = useMemo<QuickFilter[]>(() => {
    const types = typeLabels(t);
    const states = stateLabels(t);
    return [
      { id: 'unacknowledged', label: states.unacknowledged, condition: UNACKNOWLEDGED },
      { id: 'acknowledged', label: states.acknowledged, condition: ACKNOWLEDGED },
      ...NETWORK_EVENT_TYPES.map((type) => ({ id: type, label: types[type]!, condition: typeIs(type) })),
    ];
  }, [t]);

  const withChange = (run: (change: NetworkChangeEvent) => void | Promise<void>): ObjectAction<NetworkChangeEvent, never>['run'] => async (targets) => {
    const change = targets.mode === 'ids' ? changes.find(({ id }) => id === targets.ids[0]) : undefined;
    if (change) await run(change);
  };
  const current = () => (outdated ? { reason: t('discovery:networkChangesPanel.beingRead') } : true as const);
  const open = (change: NetworkChangeEvent) => (change.acknowledged ? { reason: t('discovery:networkChangesPanel.status.acknowledged') } : current());
  const actions: ObjectAction<NetworkChangeEvent, never>[] = [
    {
      id: 'details', label: t('discovery:networkChangesPanel.actions.details'), primary: true, surfaces: ['row'],
      appliesTo: () => true, run: withChange(onDetails),
    },
    ...(mayAcknowledge ? [
      {
        id: 'ack', label: t('discovery:networkChangesPanel.actions.ack'), surfaces: ['row'], blockedReason: acknowledgeOff,
        visibleFor: (change) => !change.acknowledged, appliesTo: open, run: withChange(onAcknowledge),
      },
      {
        id: 'acknowledge', label: t('discovery:networkChangeDetailModal.actions.acknowledge'), surfaces: ['bulk'], blockedReason: acknowledgeOff,
        appliesTo: open, run: async (targets) => { if (targets.mode === 'ids') onAcknowledgeTicked(targets.ids); },
      },
    ] satisfies ObjectAction<NetworkChangeEvent, never>[] : []),
    ...(mayLink ? [{
      id: 'link', label: t('discovery:networkChangesPanel.actions.link'), surfaces: ['row'], blockedReason: linkOff,
      appliesTo: current, run: withChange(onLink),
    } satisfies ObjectAction<NetworkChangeEvent, never>] : []),
  ];

  // An acknowledged one keeps no tick, whoever acknowledged it.
  const settledRows = useMemo(() => ({ rowIds: changes.filter(({ acknowledged }) => acknowledged).map(({ id }) => id) }), [changes]);

  return (
    <ObjectList<NetworkChangeEvent, never>
      listId={LIST}
      hashPrefix={CHANGES_PREFIX}
      label={t('discovery:networkChangesPanel.title')}
      object={t('discovery:networkChangesPanel.object')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={{
        kind: 'static', rows: changes, ...(more ? {} : { whole: true as const }), supports, loading, error, onRetry,
        // The server has filtered them, and put the newest first.
        matches: () => true,
      }}
      sourceKey={listKey}
      filterState={filterState}
      impliedConditions={STARTS_WITH}
      getRowId={(change) => change.id}
      getRowLabel={nameOf}
      rowSelection={mayAcknowledge}
      isSelectable={open}
      allMatching={false}
      settledRows={settledRows}
      actions={actions}
      toolbar={(api) => {
        const state = changesBarState(api);
        const showAll = (filter: FilterConditionGroup | null) => api.setFilter(withAnyState(filter));
        return (
          <div className="w-full space-y-2">
            <FilterSelect label={t('common:labels.site')} value={siteId ?? 'all'} onChange={(event) => onSite(event.target.value === 'all' ? null : event.target.value)} className="w-full sm:w-60">
              <option value="all">{t('discovery:networkChangesPanel.options.allSites')}</option>
              {siteOptions.map((site) => <option key={site.id} value={site.id}>{site.name}</option>)}
            </FilterSelect>
            <FilterBar
              state={{ ...state, clearFilters: onClearFilters }}
              fields={fields}
              hiddenFields={['baseline']}
              quickFilters={quickFilters}
              impliedConditions={api.held ? undefined : STARTS_WITH}
              supports={supports}
              advanced={false}
              describe={(field, condition) => {
                if (field.key === 'since') return t('discovery:networkChangesPanel.sinceTime', { time: formatHeldDateTime(condition.value as string) });
                return field.key === 'baseline' && baselineSubnet === null ? t('discovery:networkChangesPanel.oneBaseline') : undefined;
              }}
              end={state.impliesState && (
                <button
                  type="button"
                  onClick={() => showAll(api.filter)}
                  className="min-h-6 whitespace-nowrap text-xs font-medium text-primary underline-offset-2 hover:underline max-sm:min-h-10"
                  data-testid={`${LIST}-show-acknowledged`}
                >
                  {t('discovery:networkChangesPanel.actions.showAcknowledged')}
                </button>
              )}
              testId={`${LIST}-filter`}
            />
            {countText && <p className="text-xs text-muted-foreground" data-testid={`${LIST}-count`}>{countText}</p>}
          </div>
        );
      }}
      states={{ empty, error: errorState, forbidden: errorState }}
      testId={LIST}
    />
  );
}
