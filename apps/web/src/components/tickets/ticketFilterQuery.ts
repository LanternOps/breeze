// What the ticket queue's filter means to GET /tickets: which filters it can be
// asked for, and the request of one that it can. The endpoint joins its
// parameters with AND and takes one value of each, except of the type.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import type { TicketPriority } from './ticketConfig';
import { isTicketType, type TicketType } from './ticketType';
import { FLAG_FIELDS, isUuid, parseQueueHash, tabQuery, type LiveTab, type Tab, type TicketSort } from './ticketsPageHash';

type Entry = FilterConditionGroup['conditions'][number];
type Translate = (key: string) => string;

export const PRIORITY_ORDER: readonly TicketPriority[] = ['low', 'normal', 'high', 'urgent'];

const isFlag = (field: unknown): boolean => (FLAG_FIELDS as readonly unknown[]).includes(field);

/** The tab names the assignee itself, so the filter cannot. */
export const tabSetsAssignee = (tab: Tab): boolean => tab === 'mine' || tab === 'unassigned';

/** Whether the endpoint has a parameter for the condition as it is. */
function isSendable({ field, operator, value }: FilterCondition): boolean {
  if (field === 'type' && operator === 'in') return Array.isArray(value) && value.length > 0 && (value as unknown[]).every(isTicketType);
  if (operator !== 'equals') return false;
  if (field === 'type') return isTicketType(value);
  if (field === 'priority') return (PRIORITY_ORDER as readonly unknown[]).includes(value);
  if (field === 'category' || field === 'assignee') return typeof value === 'string' && isUuid(value);
  // A picker of fixed values asks with the text; `normalizeTicketFilter` makes it a yes.
  return isFlag(field) && (value === true || value === 'true');
}

/** Whether the queue on `tab` can be asked for the whole filter; one rule for what the bar offers and what the list accepts. */
export function ticketFilterSupports(t: Translate, tab: Tab): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const refuse = (path: number[], reason: string) => unsupported.push({ path, reason });
    const seen = new Set<string>();
    const walk = (entry: Entry, path: number[], nested: boolean): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i], true));
      else if (nested) refuse(path, t('tickets:ticketFilters.refused.nested'));
      else if (seen.has(entry.field)) refuse(path, t('tickets:ticketFilters.refused.twice'));
      else {
        seen.add(entry.field);
        if (!isSendable(entry)) refuse(path, t('tickets:ticketFilters.refused.notHere'));
        else if (entry.field === 'assignee' && tabSetsAssignee(tab)) refuse(path, t('tickets:ticketsPage.assigneeLockedTitle'));
      }
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i], isAnyOf(filter)));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/** A yes/no condition is held as `true`; a picker of fixed values writes the text. */
export function normalizeTicketFilter(filter: FilterConditionGroup | null): FilterConditionGroup | null {
  if (!filter) return null;
  const conditions = filter.conditions.map((entry) => (!isGroup(entry) && isFlag(entry.field) && entry.value === 'true' ? { ...entry, value: true } : entry));
  return { ...filter, conditions };
}

/** The filter without its conditions on the assignee; the rest stays as it is. */
export function withoutAssignee(filter: FilterConditionGroup): FilterConditionGroup | null {
  if (isAnyOf(filter)) return filter;
  const conditions = filter.conditions.filter((entry) => isGroup(entry) || entry.field !== 'assignee');
  return conditions.length > 0 ? { ...filter, conditions } : null;
}

const conditionOn = (filter: FilterConditionGroup | null, field: string): FilterCondition[] =>
  filter === null || isAnyOf(filter) ? [] : filter.conditions.filter((c): c is FilterCondition => !isGroup(c) && c.field === field);

/** The one ticket type every row of the filter has, or null: the sidebar lights that type's entry. */
export function ticketTypeOf(filter: FilterConditionGroup | null): TicketType | null {
  const [only, ...more] = conditionOn(filter, 'type');
  if (!only || more.length > 0 || !isSendable(only)) return null;
  const values = [only.value].flat() as TicketType[];
  return values.length === 1 ? values[0]! : null;
}

/** The ticket type a queue link is about, in its short form (`#type=<type>`) or in its filter. */
export const ticketTypeFromHash = (hash: string): TicketType | null => ticketTypeOf(parseQueueHash(hash).filter);

export interface TicketView {
  tab: LiveTab | 'archived';
  /** One that `ticketFilterSupports` takes. */
  filter: FilterConditionGroup | null;
  search: string;
  sort: TicketSort;
  showMerged: boolean;
  /** #14528: tickets on this site's devices; only ever a resolved site. */
  siteId: string | undefined;
}

/** The query of GET /tickets for a view, without the page. */
export function ticketListQuery({ tab, filter, search, sort, showMerged, siteId }: TicketView): string {
  // The archived tab is a normal ticket query with deleted=only (the server
  // gates it on tickets:manage and stamps each row with deletedAt).
  const params = tab === 'archived' ? new URLSearchParams({ deleted: 'only' }) : new URLSearchParams(tabQuery(tab));
  const send = (param: string, field: string) => {
    for (const { value } of conditionOn(filter, field)) params.set(param, String(value));
  };
  if (search) params.set('search', search);
  send('priority', 'priority');
  send('categoryId', 'category');
  send('ticketType', 'type');
  send('assignee', 'assignee');
  // 'triage' is the server default, so it's omitted, which also lets the
  // closed tab keep its tabQuery() sort=newest until the user picks a sort.
  if (sort !== 'triage') params.set('sort', sort);
  // #8972: merged tombstones are hidden server-side unless asked for. Sent on
  // every tab; it only changes results where closed tickets can appear.
  if (showMerged) params.set('showMerged', 'true');
  for (const field of FLAG_FIELDS) send(field, field);
  if (siteId) params.set('siteId', siteId);
  return params.toString();
}

