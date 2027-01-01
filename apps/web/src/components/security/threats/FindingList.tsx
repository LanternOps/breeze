// The threats of every source in one list: Breeze scans, SentinelOne, Huntress
// and the providers of the EDR framework.
import '@/lib/i18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_FINDING_STATES, parseFindingKey,
  type FilterCondition, type FilterConditionGroup, type FindingKey, type FindingListAnswer, type FindingRow,
} from '@breeze/shared';
import { useOrgScope } from '@/hooks/useOrgScope';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '@/lib/permissions';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { useOrgStore } from '@/stores/orgStore';
import { DeviceConditionPicker } from '../../shared/DeviceConditionPicker';
import { FilterBar } from '../../shared/filter/FilterBar';
import { isAnyOf, isGroup, saysTheSame } from '../../shared/filter/filterGroup';
import type { FilterBarProps, FilterBarState, FilterSupports, QuickFilter } from '../../shared/filter/types';
import { FilterSelect } from '../../shared/FilterSelect';
import { ObjectList, type ListToolbarApi } from '../../shared/list/ObjectList';
import { LoadingState } from '../../shared/states/LoadingState';
import { useFindingActions } from './findingActions';
import { DEFAULT_FINDING_COLUMNS, DEVICE_FINDING_COLUMNS, findingColumns } from './findingColumns';
import { FindingDrawer } from './FindingDrawer';
import { ALL_STATES, DEFAULT_FINDING_SORT, findingFilterFields } from './findingFilters';
import { FINDINGS_PREFIX, OPEN_KEY } from './findingLinks';
import { FindingSourceNotes, FindingsEmpty } from './FindingSourceNotes';
import { createFindingsSource } from './findingsSource';
import { useIncidentAction } from './incidentAction';
import { useListReads } from './useListReads';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type Entry = FilterConditionGroup['conditions'][number];

/** What the list is asked for while the filter names no state. */
const OPEN_CONDITION: FilterCondition = { field: 'state', operator: 'in', value: [...DEFAULT_FINDING_STATES] };
const STARTS_WITH = [OPEN_CONDITION];
const ALL_CONDITION: FilterCondition = { field: 'state', operator: 'in', value: ALL_STATES };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isOn = (field: string) => (entry: Entry): boolean => !isGroup(entry) && entry.field === field;
const entriesOf = (filter: FilterConditionGroup | null): Entry[] => filter?.conditions ?? [];
const and = (conditions: Entry[]): FilterConditionGroup | null => (conditions.length > 0 ? { operator: 'AND', conditions } : null);
const isOpen = (entry: Entry): boolean => !isGroup(entry) && saysTheSame(entry, OPEN_CONDITION);
const namesState = (filter: FilterConditionGroup | null): boolean => entriesOf(filter).some((c) => isOn('state')(c) || isOn('status')(c));

/** The filter without its organization. An "any of" is one the list refuses; it stays, so that the list goes on to say so. */
export const withoutOrganization = (filter: FilterConditionGroup | null): FilterConditionGroup | null =>
  filter === null || isAnyOf(filter) ? filter : and(filter.conditions.filter((c) => !isOn('orgId')(c)));

/**
 * The bar's own view of the list's filter. A filter without a state asks for
 * what is open, so the bar shows that condition and draws "Open" as on; it is
 * never written into the filter. Taken out of the bar, it leaves every state.
 */
function barState(api: ListToolbarApi): FilterBarState & { impliesOpen: boolean } {
  const impliesOpen = !api.held && !namesState(api.filter);
  return {
    ...api,
    impliesOpen,
    filter: impliesOpen ? and([...entriesOf(api.filter), OPEN_CONDITION]) : api.filter,
    setFilter: (next, opts) => {
      if (opts?.stored || (next !== null && isAnyOf(next))) return api.setFilter(next, opts);
      const entries = entriesOf(next);
      const rest = entries.filter((c) => !isOpen(c));
      if (impliesOpen) return api.setFilter(rest.length < entries.length || namesState(next) ? and(rest) : and([...rest, ALL_CONDITION]), opts);
      // A link can have written it out: taken out again, it leaves every state here too.
      if (entriesOf(api.filter).some(isOpen) && !namesState(next)) return api.setFilter(and([...entries, ALL_CONDITION]), opts);
      // Written out it says the same, unless a stored word stands beside it.
      return api.setFilter(rest.some(isOn('status')) ? next : and(rest), opts);
    },
  };
}

interface FindingToolbarProps {
  api: ListToolbarApi;
  supports: FilterSupports;
  answer: FindingListAnswer | null;
  /** The one organization the list is of; undefined for all of the person's. */
  orgId: string | undefined;
  deviceId: string | undefined;
  presetChip: { label: string } | undefined;
  /** Moves the focus into the list: the button that was pressed goes with what it did. */
  keepFocus(): void;
  /** The organization that the header stands on, null for all; a change takes the filter's organization out. */
  switcherOrgId: string | null;
  testId: string;
}

function FindingToolbar({ api, supports, answer, orgId, deviceId, presetChip, keepFocus, switcherOrgId, testId }: FindingToolbarProps) {
  const { t } = useTranslation('threats');
  const state = barState(api);
  const { filter, setFilter } = api;

  const shownFor = useRef(switcherOrgId);
  useIsomorphicLayoutEffect(() => {
    if (shownFor.current === switcherOrgId) return;
    shownFor.current = switcherOrgId;
    const kept = withoutOrganization(filter);
    if (!same(kept, filter)) setFilter(kept);
  }, [switcherOrgId, filter, setFilter]);

  // The header reads them all, by name; they may arrive after this bar is drawn.
  const organizations = useOrgStore((s) => s.organizations);
  const hidden = useMemo(
    () => [...(orgId || organizations.length === 0 ? ['orgId'] : []), ...(deviceId ? ['deviceId'] : [])],
    [orgId, deviceId, organizations],
  );
  const fields = useMemo(() => findingFilterFields(t), [t]);
  const counts = answer?.counts;
  const quickFilters: QuickFilter[] = [
    { id: 'open', label: t('threatFilters:states.open'), count: counts && counts.state.open + counts.state.in_progress, condition: OPEN_CONDITION, activeLabel: t('threats:filter.open') },
    { id: 'contained', label: t('threatFilters:states.contained'), count: counts?.state.contained, condition: { field: 'state', operator: 'in', value: ['contained'] } },
    { id: 'critical', label: t('threats:filter.critical'), count: counts?.severity.critical, condition: { field: 'severity', operator: 'equals', value: 'critical' } },
    { id: 'no-incident', label: t('threats:filter.noIncident'), count: counts?.withoutIncident, condition: { field: 'hasIncident', operator: 'equals', value: false }, activeLabel: t('threats:filter.noIncident') },
  ];

  const chosenDevice = entriesOf(filter).find(isOn('deviceId')) as FilterCondition | undefined;
  const device = answer?.data.find((row) => row.device?.id === chosenDevice?.value)?.device;
  const describe: FilterBarProps['describe'] = (field, condition) => {
    const { value } = condition;
    if (isOpen(condition)) return t('threats:filter.open');
    if (field.key === 'state' && same(value, ALL_STATES)) return t('threats:filter.allStates');
    if (field.key === 'orgId') {
      const name = organizations.find((org) => org.id === value)?.name;
      return name === undefined ? t('threats:filter.oneOrganization') : t('threats:filter.organizationIs', { name });
    }
    if (field.key !== 'deviceId') return undefined;
    return device && value === device.id
      ? t('threats:filter.deviceIs', { name: deviceDisplayLabel(device.displayName, device.hostname, device.id) })
      : t('threats:filter.oneDevice');
  };
  const conditionEditor: FilterBarProps['conditionEditor'] = (field, condition, onChange) => {
    const value = String(condition.value ?? '');
    const choose = (id: string) => onChange({ ...condition, operator: 'equals', value: id });
    if (field.key === 'deviceId') return <DeviceConditionPicker value={value} onChange={choose} orgId={orgId} />;
    if (field.key !== 'orgId') return undefined;
    return (
      <FilterSelect label={field.label} value={value} onChange={(event) => choose(event.target.value)} data-testid={`${testId}-filter-organization`} className="w-full">
        {/* What the condition holds is shown as it is, also when it is no choice. */}
        {!organizations.some((org) => org.id === value) && (
          <option value={value} disabled>{value === '' ? t('common:filters.value.selectValue') : t('threats:filter.oneOrganization')}</option>
        )}
        {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
      </FilterSelect>
    );
  };

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      // Beside a stored word of the source the list does not start with a state; a filter it cannot send can always be cleared.
      impliedConditions={api.held || entriesOf(filter).some(isOn('status')) ? undefined : STARTS_WITH}
      hiddenFields={hidden}
      supports={supports}
      search={{ scope: t('threats:search'), maxLength: 200, wait: false }}
      // The endpoint takes one flat list of conditions.
      advanced={false}
      presetChip={presetChip}
      describe={describe}
      conditionEditor={conditionEditor}
      end={state.impliesOpen && (
        <button
          type="button"
          onClick={() => {
            setFilter(and([...entriesOf(filter), ALL_CONDITION]));
            keepFocus();
          }}
          className="min-h-6 whitespace-nowrap text-xs font-medium text-primary underline-offset-2 hover:underline max-sm:min-h-10"
          data-testid={`${testId}-show-all-states`}
        >
          {t('threats:filter.showAllStates')}
        </button>
      )}
      testId={`${testId}-filter`}
    />
  );
}

const openKeyOf = (hash: string): FindingKey | null => {
  const key = parseHashGrammar(hash, []).params[OPEN_KEY]?.[0];
  return key !== undefined && parseFindingKey(key) ? (key as FindingKey) : null;
};
const here = (hash: string): string => window.location.pathname + window.location.search + hash;

export interface FindingListProps {
  /** Fixes the list to one device. */
  deviceId?: string;
  /** Fixes the list to one organization, whatever the header stands on. */
  orgId?: string;
  /** Names what the list is fixed to. */
  presetChip?: { label: string };
  /** The person's columns, order and page size are kept under this name. */
  listId: string;
  testId: string;
  /** Count it up to read the rows again in place: ticks, page and open questions stay. */
  refreshToken?: number;
  /** An action of the list or of its drawer was sent and is answered, "Create incident" included. */
  onChanged?(): void;
}

export function FindingList({ deviceId, orgId: ownOrgId, presetChip, listId, testId, refreshToken: asked = 0, onChanged }: FindingListProps): JSX.Element {
  const { t } = useTranslation('threats');
  const scope = useOrgScope();
  // Nothing is requested until the header has settled, so a first load never
  // shows every organization's threats and then narrows.
  const settled = ownOrgId !== undefined || scope.status !== 'loading';
  const orgId = ownOrgId ?? scope.orgId ?? undefined;

  // The answer is of one source: another organization's or device's counts and notes are not shown.
  const place = JSON.stringify([orgId, deviceId]);
  const [heard, setHeard] = useState<{ place: string; answer: FindingListAnswer } | null>(null);
  const answer = heard?.place === place ? heard.answer : null;
  const stableT = useStableT(t);
  const source = useMemo(
    () => createFindingsSource({ t: stableT, orgId, deviceId, onAnswer: (next) => setHeard({ place, answer: next }) }),
    [stableT, orgId, deviceId, place],
  );
  const [own, setOwn] = useState(0);
  const readAgain = useCallback(() => setOwn((n) => n + 1), []);
  const refreshToken = asked + own;
  const reads = useListReads(source.list, refreshToken, readAgain);
  const { rowOf } = source;
  const changed = () => {
    readAgain();
    onChanged?.();
  };

  // The open finding is in the address: Back closes it, and a link opens it whatever the list shows.
  const [openKey, setOpenKey] = useHashState<FindingKey | null>(null, openKeyOf);
  const open = useCallback((row: FindingRow) => {
    window.location.hash = writeHashKeys(window.location.hash, { [OPEN_KEY]: [row.key] }, []);
    setOpenKey(row.key);
  }, [setOpenKey]);
  const close = useCallback(() => {
    if (openKeyOf(window.location.hash) !== null) replaceUrl(here(writeHashKeys(window.location.hash, { [OPEN_KEY]: null }, [])));
    setOpenKey(null);
  }, [setOpenKey]);
  // It can be of the organization that the person just left.
  const settledPlace = useRef<string | null>(null);
  useEffect(() => {
    if (!settled) return;
    const switched = settledPlace.current !== null && settledPlace.current !== place;
    settledPlace.current = place;
    if (switched) close();
  }, [settled, place, close]);

  const sent = useFindingActions({ rowOf, onChanged: changed, focusTarget: () => region.current });
  const incidents = useIncidentAction({ rowOf, onChanged: changed });
  const actions = [...sent.actions, ...incidents.actions];
  const { can } = usePermissions();
  const mayTick = actions.some(({ surfaces, permission }) => {
    const [resource, action] = (permission ?? '').split(':') as Parameters<typeof can>;
    return surfaces.includes('bulk') && (!permission || can(resource, action));
  });
  const defaultColumns = deviceId ? DEVICE_FINDING_COLUMNS : DEFAULT_FINDING_COLUMNS;
  const columns = findingColumns({ t, onOpen: open, pendingOf: sent.pendingOf, incidentOf: incidents.incidentOf });

  // The list hands its filter to the toolbar alone; the notes and the empty text change it too.
  const list = useRef<ListToolbarApi | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const sources = answer?.sources ?? [];
  const region = useRef<HTMLDivElement>(null);
  const keepFocus = () => region.current?.focus({ preventScroll: true });

  if (!settled) return <LoadingState layout="rows" columns={defaultColumns.length} testId={`${testId}-settling`} />;
  return (
    <div ref={region} tabIndex={-1} role="group" aria-label={t('threats:title')} className="space-y-3 focus:outline-none">
      {answer && !forbidden && (
        <FindingSourceNotes
          sources={sources}
          siteLimited={answer.siteLimited}
          onShowDisconnected={() => {
            const now = list.current;
            now?.setFilter(and([...entriesOf(now.filter).filter((c) => !isOn('disconnected')(c)), { field: 'disconnected', operator: 'equals', value: true }]));
            keepFocus();
          }}
        />
      )}
      <ObjectList<FindingRow, string>
        key={reads.listKey}
        listId={listId}
        hashPrefix={FINDINGS_PREFIX}
        label={t('threats:title')}
        object={t('common:stateParts.objects.threats')}
        columns={columns}
        defaultColumns={defaultColumns}
        source={reads.source}
        sourceKey={JSON.stringify([ownOrgId, deviceId])}
        getRowId={(row) => row.key}
        getRowLabel={(row) => row.title}
        actions={actions}
        rowSelection={mayTick}
        allMatching={false}
        defaultSort={{ ...DEFAULT_FINDING_SORT }}
        refreshToken={refreshToken}
        openRowOnEnter
        toolbar={(api) => {
          list.current = api;
          return (
            <FindingToolbar
              api={api}
              supports={source.list.supports!}
              answer={answer}
              orgId={orgId}
              deviceId={deviceId}
              presetChip={presetChip}
              keepFocus={keepFocus}
              switcherOrgId={scope.orgId}
              testId={testId}
            />
          );
        }}
        impliedConditions={STARTS_WITH}
        states={{
          empty: <FindingsEmpty sources={sources} filtered={false} />,
          noMatch: <FindingsEmpty sources={sources} filtered onClearFilters={() => list.current?.clearFilters()} />,
        }}
        onForbiddenChange={setForbidden}
        testId={testId}
      />
      {sent.dialog}
      {incidents.dialog}
      <FindingDrawer findingKey={openKey} orgId={ownOrgId} deviceId={deviceId} onClose={close} onChanged={changed} />
    </div>
  );
}
