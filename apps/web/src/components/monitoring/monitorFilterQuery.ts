// What the Monitors filter means. The page holds every row, so the filter and
// the search are applied here, in the browser.
import { MONITOR_KINDS, type FilterCondition, type FilterConditionGroup, type FilterOperator } from '@breeze/shared';
import { writeHashKeys } from '@/lib/hashParams';
import { isOrgIdForHash } from '../devices/orgIdShape';
import { yesNoValue } from '../filters/filterValueLabels';
import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import type { ListQueryState } from '../shared/list/types';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import type { MonitorRow } from './monitorListActions';

type Entry = FilterConditionGroup['conditions'][number];
type Translate = (key: string) => string;

/** Most severe first, as the filter offers them. */
export const MONITOR_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
/** The owner of a monitor that is for every organization; any other owner is an organization's id. */
export const PARTNER_OWNER = 'partner';

interface FieldRule {
  operators: readonly FilterOperator[];
  /** Whether one value is one that a monitor can have. */
  takes(value: unknown): boolean;
}

/** One rule per field, for what the bar offers and what a link may hold. The first operator is the one a new filter starts with. */
export const MONITOR_FIELD_RULES = {
  severity: { operators: ['equals', 'in', 'notEquals', 'notIn'], takes: (v) => (MONITOR_SEVERITIES as readonly unknown[]).includes(v) },
  // A list first: a new filter then waits for a choice instead of taking the first of the kinds or owners.
  kind: { operators: ['in', 'notIn', 'equals', 'notEquals'], takes: (v) => (MONITOR_KINDS as readonly unknown[]).includes(v) },
  owner: { operators: ['in', 'notIn', 'equals', 'notEquals'], takes: (v) => v === PARTNER_OWNER || (typeof v === 'string' && isOrgIdForHash(v)) },
  enabled: { operators: ['equals'], takes: (v) => yesNoValue(v) !== null },
} satisfies Record<string, FieldRule>;

export type MonitorFilterField = keyof typeof MONITOR_FIELD_RULES;

const isList = (operator: FilterOperator): boolean => operator === 'in' || operator === 'notIn';

function isKnown({ field, operator, value }: FilterCondition): boolean {
  if (!Object.hasOwn(MONITOR_FIELD_RULES, field)) return false;
  const rule: FieldRule = MONITOR_FIELD_RULES[field as MonitorFilterField];
  if (!rule.operators.includes(operator)) return false;
  return isList(operator) ? Array.isArray(value) && value.every((v) => rule.takes(v)) : rule.takes(value);
}

/** Whether the list can apply the whole filter; one rule for what the bar offers and what the list accepts. */
export function monitorFilterSupports(t: Translate): FilterSupports {
  const complete = completeConditionsOnly(t('common:filterBar.noValue'));
  return (filter) => {
    const answer = complete(filter);
    const unsupported = answer.ok ? [] : [...answer.unsupported];
    const blank = new Set(unsupported.map(({ path }) => path.join('.')));
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (!blank.has(path.join('.')) && !isKnown(entry)) unsupported.push({ path, reason: t('monitoring:monitorFilters.notHere') });
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

function valueOf(row: MonitorRow, field: MonitorFilterField): unknown {
  switch (field) {
    case 'severity': return row.severity;
    case 'kind': return row.kind;
    case 'owner': return row.orgId?.toLowerCase() ?? PARTNER_OWNER;
    case 'enabled': return row.enabled;
  }
}

function meets(row: MonitorRow, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR' ? entry.conditions.some((c) => meets(row, c)) : entry.conditions.every((c) => meets(row, c));
  }
  const held = valueOf(row, entry.field as MonitorFilterField);
  const same = (value: unknown) =>
    entry.field === 'enabled' ? yesNoValue(value) === held : (typeof value === 'string' ? value.toLowerCase() : value) === held;
  const chosen = Array.isArray(entry.value) ? (entry.value as unknown[]).some(same) : same(entry.value);
  return entry.operator === 'notEquals' || entry.operator === 'notIn' ? !chosen : chosen;
}

/** Whether the list shows the row. `texts`: what the row reads as; the search looks in each on its own. Only for a filter that `monitorFilterSupports` takes. */
export function matchesMonitor(row: MonitorRow, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>, texts: readonly string[]): boolean {
  const needle = search.trim().toLowerCase();
  if (needle !== '' && !texts.some((text) => text.toLowerCase().includes(needle))) return false;
  return filter === null || meets(row, filter);
}

// ---- the hash: `#<view>&<list keys>` ----

export type MonitorsView = 'all' | 'needs-conversion';

const segments = (hash: string): string[] => hash.replace(/^#/, '').split('&');

export const viewFromHash = (hash: string): MonitorsView => (segments(hash)[0] === 'needs-conversion' ? 'needs-conversion' : 'all');

/** The hash with this view on screen. Both views carry the list's filter, search, sort and page. */
export function hashForView(hash: string, view: MonitorsView): string {
  const next = [...(view === 'all' ? [] : [view]), ...segments(hash).filter((s) => s.indexOf('=') > 0)].join('&');
  return next ? `#${next}` : '';
}

const namesOrganization = (entry: Entry): boolean =>
  isGroup(entry)
    ? entry.conditions.some(namesOrganization)
    : entry.field === 'owner' && [entry.value].flat().some((v) => v !== PARTNER_OWNER);

/**
 * The conditions that name no organization. An "any of" is one condition:
 * without one of its entries it would leave other rows out, so it goes whole.
 */
const withoutOrganizations = (group: FilterConditionGroup): Entry[] =>
  isAnyOf(group) && namesOrganization(group)
    ? []
    : group.conditions.flatMap((entry): Entry[] => {
        if (!namesOrganization(entry)) return [entry];
        if (!isGroup(entry)) return [];
        const conditions = withoutOrganizations(entry);
        return conditions.length > 0 ? [{ ...entry, conditions }] : [];
      });

const refuses = monitorFilterSupports((key) => key);

/**
 * What of the hash means the same in another organization, or null: all but the
 * page (of the rule lists beside it too) and the conditions that name an organization. A filter that cannot be
 * read or applied is kept as it is, so the list goes on holding.
 */
export function hashAcrossOrgSwitch(hash: string): string | null {
  const { filter, unreadableFilter } = parseListHash(hash);
  let kept = unreadableFilter ?? encodeListFilter(filter);
  if (filter && refuses(filter).ok) {
    kept = encodeListFilter({ ...filter, conditions: withoutOrganizations(filter) });
  }
  return writeHashKeys(hashForView(hash, viewFromHash(hash)), { filters: kept ? [kept] : null, page: null, 'builtin.page': null, 'legacy.page': null }, ['needs-conversion']) || null;
}
