// The filter of /alerts/correlations. The page holds the groups it was given,
// so the filter and the search are applied here, in the browser.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import { severityOrder } from './alertConfig';
import type { AlertGroup } from './correlatedRca';

type Entry = FilterConditionGroup['conditions'][number];

/** What a group itself can be; its alerts have more states. */
const GROUP_STATUSES = ['open', 'acknowledged', 'resolved'] as const;

/** The recorded status, or without one what the alerts of the group say. */
export function alertGroupStatus({ status, alerts }: Pick<AlertGroup, 'status' | 'alerts'>): string {
  if (status) return status;
  const unfinished = alerts.filter((alert) => alert.status !== 'resolved' && alert.status !== 'dismissed');
  if (alerts.length > 0 && unfinished.length === 0) return 'resolved';
  return unfinished.length > 0 && unfinished.every((alert) => alert.status === 'acknowledged') ? 'acknowledged' : 'open';
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CHOICE: FilterOperator[] = ['equals', 'in', 'notEquals', 'notIn'];

/** Per field: the values a group can have, and the one that this group has. */
const FIELDS: Record<string, { takes(value: unknown): boolean; of(group: AlertGroup): string | undefined }> = {
  status: { takes: (v) => (GROUP_STATUSES as readonly unknown[]).includes(v), of: alertGroupStatus },
  severity: { takes: (v) => (severityOrder as readonly unknown[]).includes(v), of: (g) => g.rootCause.severity },
  orgId: { takes: (v) => typeof v === 'string' && UUID.test(v), of: (g) => g.orgId?.toLowerCase() },
};

const chosenBy = ({ value }: FilterCondition): unknown[] => (Array.isArray(value) ? value : [value]);

function isKnown(condition: FilterCondition): boolean {
  if (!Object.hasOwn(FIELDS, condition.field) || !CHOICE.includes(condition.operator)) return false;
  const isList = condition.operator === 'in' || condition.operator === 'notIn';
  return Array.isArray(condition.value) === isList && chosenBy(condition).every(FIELDS[condition.field]!.takes);
}

/** Whether the page can apply the whole filter; one rule for what the bar offers and what a link may hold. */
export function alertGroupFilterSupports(t: TFunction): FilterSupports {
  const complete = completeConditionsOnly(t('common:filterBar.noValue'));
  return (filter) => {
    const answer = complete(filter);
    const unsupported = answer.ok ? [] : [...answer.unsupported];
    const blank = new Set(unsupported.map(({ path }) => path.join('.')));
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (!blank.has(path.join('.')) && !isKnown(entry)) unsupported.push({ path, reason: t('alerts:correlatedAlertGroups.filters.notHere') });
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

function meets(group: AlertGroup, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR' ? entry.conditions.some((c) => meets(group, c)) : entry.conditions.every((c) => meets(group, c));
  }
  const held = FIELDS[entry.field]!.of(group);
  const chosen = chosenBy(entry).some((v) => String(v).toLowerCase() === held);
  return entry.operator === 'notEquals' || entry.operator === 'notIn' ? !chosen : chosen;
}

/** The search looks in the title and the device of every alert of the group. Only for a filter that the page supports. */
export function matchesAlertGroup(group: AlertGroup, filter: FilterConditionGroup | null, search: string): boolean {
  const needle = search.trim().toLowerCase();
  const texts = [group.rootCause, ...group.alerts].flatMap((alert) => [alert.title, alert.device, alert.deviceName, alert.subjectName, alert.ownerLabel]);
  if (needle !== '' && !texts.some((text) => text?.toLowerCase().includes(needle))) return false;
  return filter === null || meets(group, filter);
}

/** The organizations a filter names, as it writes them. */
export const orgsInFilter = (entry: Entry | null): string[] => {
  if (entry === null) return [];
  if (isGroup(entry)) return entry.conditions.flatMap(orgsInFilter);
  return entry.field === 'orgId' ? chosenBy(entry).map(String).filter((v) => v !== '') : [];
};

export function alertGroupFilterFields(t: TFunction): FilterFieldDefinition[] {
  const own = { category: 'alertGroup', categoryLabel: t('alerts:correlatedAlertGroups.filters.category'), type: 'enum' as const, operators: CHOICE };
  const labelled = (values: readonly string[], label: (value: string) => string) => ({
    enumValues: [...values], enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
  });
  return [
    { ...own, key: 'status', label: t('alerts:alertList.status'), ...labelled(GROUP_STATUSES, (v) => t(/* i18n-dynamic */ `alerts:correlatedAlertGroups.status.${v}`)) },
    { ...own, key: 'severity', label: t('alerts:alertList.severity'), ...labelled(severityOrder, (v) => t(/* i18n-dynamic */ `alerts:correlatedAlertGroups.severity.${v}`)) },
    // The bar brings the organizations. A list first: a new filter then waits for a choice instead of taking the first organization.
    { ...own, key: 'orgId', label: t('common:labels.organization'), operators: ['in', 'notIn', 'equals', 'notEquals'], enumValues: [], enumLabels: {} },
  ];
}

export const alertGroupQuickFilters = (t: TFunction): QuickFilter[] => [
  { id: 'open', label: t('alerts:correlatedAlertGroups.status.open'), condition: { field: 'status', operator: 'equals', value: 'open' } },
  ...(['critical', 'high'] as const).map((value): QuickFilter => ({
    id: value, label: t(/* i18n-dynamic */ `alerts:correlatedAlertGroups.severity.${value}`), condition: { field: 'severity', operator: 'equals', value },
  })),
];
