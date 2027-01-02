// The shared filter bar with what the ticket queue brings to it: the ticket's
// own fields, with the names the page has read, and the list's sort and "Show merged".
import '@/lib/i18n';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { usePermissions } from '../../lib/permissions';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import type { FilterCondition } from '@breeze/shared';
import { isGroup } from '../shared/filter/filterGroup';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { FilterSelect } from '../shared/FilterSelect';
import { FilterToggle } from '../shared/FilterToggle';
import type { TicketPriority, TicketStatus } from './ticketConfig';
import { ticketStatusName } from './ticketStatusName';
import TicketDeviceFilter from './TicketDeviceFilter';
import { ticketFilterFields, ticketQuickFilters } from './ticketFilterCatalog';
import { tabSetsAssignee } from './ticketFilterQuery';
import { SORT_OPTIONS, isTicketSort, isUuid, type Tab, type TicketSort } from './ticketsPageHash';

export interface TicketFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can be asked for. */
  supports: FilterSupports;
  tab: Tab;
  /** Every category that is known by name; one that is not active can only be named, not chosen. */
  categories: ReadonlyArray<{ id: string; name: string; isActive?: boolean }>;
  /** null: the user list cannot be read, so no assignee is offered. */
  assignees: ReadonlyArray<{ id: string; name: string | null; email: string }> | null;
  /** The tickets on screen: they name the device of a filter that a link brought. */
  tickets: ReadonlyArray<{ deviceId: string | null; deviceHostname: string | null }>;
  config: TicketConfig | null;
  sort: TicketSort;
  onSort(next: TicketSort): void;
  showMerged: boolean;
  onShowMerged(next: boolean): void;
  /** The list is of this one organization, whatever the header shows: its devices are offered. */
  orgId?: string;
}

type Named = { values: string[]; labels: Record<string, string> };
const NAMED_FIELDS = ['category', 'assignee', 'device'];

export default function TicketFilterBar({ state, supports, tab, categories, assignees, tickets, config, sort, onSort, showMerged, onShowMerged, orgId }: TicketFilterBarProps) {
  const { t } = useTranslation('tickets');
  const mayReadDevices = usePermissions().can('devices', 'read');
  // Devices are searched, not listed: a name is known once its device was chosen or stands on a ticket, else it is read.
  const [chosenDevices, setChosenDevices] = useState<Record<string, string>>({});
  const knownDevices = useMemo<Record<string, string>>(
    () => ({ ...Object.fromEntries(tickets.flatMap((tk) => (tk.deviceId && tk.deviceHostname ? [[tk.deviceId, tk.deviceHostname]] : []))), ...chosenDevices }),
    [tickets, chosenDevices],
  );
  const heldDevice = state.filter?.conditions.find((entry): entry is FilterCondition => !isGroup(entry) && entry.field === 'device')?.value;
  const unnamedDevice = typeof heldDevice === 'string' && isUuid(heldDevice) && !Object.hasOwn(knownDevices, heldDevice) ? heldDevice : null;
  const readDevice = useDeviceOptions({ orgId, includeIds: unnamedDevice ? [unnamedDevice] : [], limit: 1, enabled: mayReadDevices && unnamedDevice !== null });
  const names = useMemo<Record<string, Named>>(() => ({
    category: {
      values: categories.filter((c) => c.isActive !== false).map((c) => c.id),
      labels: Object.fromEntries(categories.map((c) => [c.id, c.name])),
    },
    assignee: {
      values: (assignees ?? []).map((u) => u.id),
      labels: Object.fromEntries((assignees ?? []).map((u) => [u.id, u.name || u.email])),
    },
    device: {
      values: [],
      labels: { ...Object.fromEntries(readDevice.options.map((d) => [d.id, deviceDisplayLabel(d.displayName, d.hostname, d.id)])), ...knownDevices },
    },
  }), [categories, assignees, readDevice.options, knownDevices]);
  const fields = useMemo(() => ticketFilterFields(t).map((field) => {
    // A partner names its priorities and statuses itself.
    if (field.key === 'priority') {
      const own = (v: string) => config?.priorities[v as TicketPriority]?.label ?? field.enumLabels![v]!;
      return { ...field, enumLabels: Object.fromEntries(field.enumValues!.map((v) => [v, own(v)])) };
    }
    if (field.key === 'status') {
      const own = (v: string) => ticketStatusName(t, v as TicketStatus, null, config);
      return { ...field, enumLabels: Object.fromEntries(field.enumValues!.map((v) => [v, own(v)])) };
    }
    const named = names[field.key];
    return named ? { ...field, enumLabels: { ...field.enumLabels, ...named.labels } } : field;
  }), [t, config, names]);
  const quickFilters = useMemo(() => ticketQuickFilters(t), [t]);
  const hiddenFields = useMemo(() => [
    ...(names.category!.values.length === 0 ? ['category'] : []),
    ...(names.assignee!.values.length === 0 || tabSetsAssignee(tab) ? ['assignee'] : []),
    // The device list would be refused.
    ...(mayReadDevices ? [] : ['device']),
  ], [names, tab, mayReadDevices]);

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, { value }) =>
      NAMED_FIELDS.includes(field.key) && !Object.hasOwn(names[field.key]!.labels, String(value))
        ? t('ticketFilters.nameNotKnown', { field: field.label })
        : undefined,
    [names, t],
  );
  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) => {
      if (field.key === 'device') {
        return (
          <TicketDeviceFilter
            orgId={orgId}
            value={String(condition.value ?? '')}
            onChange={(id, name) => {
              setChosenDevices((known) => ({ ...known, [id]: name }));
              onChange({ ...condition, operator: 'equals', value: id });
            }}
          />
        );
      }
      const named = Object.hasOwn(names, field.key) ? names[field.key]! : null;
      if (!named) return undefined;
      const value = String(condition.value ?? '');
      const { [value]: held } = named.labels;
      return (
        <FilterSelect
          label={field.label}
          value={value}
          onChange={(e) => onChange({ ...condition, operator: 'equals', value: e.target.value })}
          data-testid={`tickets-filter-${field.key}`}
          className="w-full"
        >
          {/* What the condition holds is shown as it is, also when it is no choice. */}
          {!named.values.includes(value) && (
            <option value={value} disabled>{value === '' ? t('common:filters.value.selectValue') : held ?? t('ticketFilters.nameNotKnown', { field: field.label })}</option>
          )}
          {named.values.map((id) => <option key={id} value={id}>{named.labels[id]}</option>)}
        </FilterSelect>
      );
    },
    [names, t, orgId],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={hiddenFields}
      supports={supports}
      // The page waits after the last key itself: nothing may be selected meanwhile.
      search={{ scope: t('ticketsPage.searchPlaceholder'), wait: false }}
      // The endpoint takes one flat list of conditions.
      advanced={false}
      describe={describe}
      conditionEditor={conditionEditor}
      // On a phone the list needs the height.
      foldEnd={{ on: showMerged ? 1 : 0 }}
      end={
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <FilterSelect
            label={t('ticketsPage.sortTickets')}
            value={sort}
            onChange={(e) => { if (isTicketSort(e.target.value)) onSort(e.target.value); }}
            data-testid="ticket-sort"
            // py-1 + leading-tight: the forms plugin's own padding would clip the text at this height.
            className={cn('h-8 max-w-[180px] px-2 py-1 leading-tight', sort === 'triage' && 'text-muted-foreground')}
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{t(/* i18n-dynamic */ `ticketsPage.sort.${o.labelKey}`)}</option>
            ))}
          </FilterSelect>
          {/* Adds rows, so it is no filter. */}
          <FilterToggle label={t('ticketsPage.showMerged')} checked={showMerged} onChange={onShowMerged} data-testid="ticket-list-show-merged" />
        </div>
      }
      testId="tickets-filter-bar"
      testIds={(part) => (part === 'search' ? 'tickets-search-input' : undefined)}
    />
  );
}
