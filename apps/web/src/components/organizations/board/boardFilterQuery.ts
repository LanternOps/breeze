// What the filter of the organizations list means. The page holds every live organization, so the
// filter and the search are applied here, in the browser. Part of the answer comes from the
// readiness check, which can be missing for a row: the row is then neither in nor out, but unknown.
import type { FilterCondition, FilterConditionGroup, FilterOperator } from '@breeze/shared';
import { writeHashKeys } from '@/lib/hashParams';
import { hasUnlinked, type BoardRow, type ReadinessCapabilities } from '@/lib/orgReadiness';
import { yesNoValue } from '../../filters/filterValueLabels';
import { completeConditionsOnly } from '../../shared/filter/completeConditionsOnly';
import { isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports } from '../../shared/filter/types';
import { encodeListFilter } from '../../shared/list/listFilterCodec';
import type { ListQueryState } from '../../shared/list/types';

type Entry = FilterConditionGroup['conditions'][number];
type Query = Pick<ListQueryState, 'filter' | 'search'>;

/** Yes/no questions the readiness check answers, in the order of the figures above the list. */
export const CHECKED_FIELDS = ['setupIncomplete', 'accountMissing', 'unlinked', 'openTickets'] as const;
export type CheckedField = (typeof CHECKED_FIELDS)[number];
/** The states an organization of the list can have. `archived` stands for every row of the archive, also one still on its way there. */
export const STATUS_VALUES = ['active', 'trial', 'suspended', 'churned', 'offboarding', 'merging', 'archived'] as const;
export const STATUS_OPERATORS: readonly FilterOperator[] = ['in', 'equals', 'notIn', 'notEquals'];

const isChecked = (field: string): field is CheckedField => (CHECKED_FIELDS as readonly string[]).includes(field);
const valuesOf = ({ value }: FilterCondition): unknown[] => (Array.isArray(value) ? value : [value]);

/** The check leaves a section out for a person who may not read it: there is no figure to filter by then. */
export function hasFigures(field: CheckedField, capabilities: ReadinessCapabilities | null): boolean {
  if (field === 'openTickets') return capabilities?.tickets === true;
  if (field === 'unlinked') return capabilities?.integrations === true;
  return true;
}

function isKnown({ field, operator, value }: FilterCondition): boolean {
  if (isChecked(field)) return operator === 'equals' && yesNoValue(value) !== null;
  if (field !== 'status' || !STATUS_OPERATORS.includes(operator)) return false;
  if ((operator === 'in' || operator === 'notIn') !== Array.isArray(value)) return false;
  return valuesOf({ field, operator, value }).every((v) => (STATUS_VALUES as readonly unknown[]).includes(v));
}

/** Whether the list can apply the whole filter; one rule for what the bar offers and what a link may hold. */
export function boardFilterSupports(t: (key: string) => string, capabilities: ReadinessCapabilities | null): FilterSupports {
  const complete = completeConditionsOnly(t('common:filterBar.noValue'));
  return (filter) => {
    const answer = complete(filter);
    const unsupported = answer.ok ? [] : [...answer.unsupported];
    const blank = new Set(unsupported.map(({ path }) => path.join('.')));
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) return entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      if (blank.has(path.join('.'))) return;
      // Before the first answer of the check nobody knows what is left out of it.
      const withheld = capabilities !== null && isChecked(entry.field) && !hasFigures(entry.field, capabilities);
      if (withheld || !isKnown(entry)) unsupported.push({ path, reason: t('organizations:orgBoard.filters.notHere') });
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/** One answer of the check for a row; null while, or because, there is none. */
export function checkedAnswer(field: CheckedField, row: BoardRow): boolean | null {
  if (row.state !== 'ready') return null;
  switch (field) {
    case 'setupIncomplete': return (row.chips?.setup.length ?? 0) > 0;
    case 'accountMissing': return (row.chips?.account.length ?? 0) > 0;
    case 'unlinked': return hasUnlinked(row.badges);
    case 'openTickets': return (row.readiness?.tickets?.open ?? 0) > 0;
  }
}

export const statusOf = (row: BoardRow): string => (row.org.archived === true ? 'archived' : row.org.status);

/** True, false, or null for "not known": no answer of one part can settle it. */
function every(answers: Array<boolean | null>): boolean | null {
  if (answers.includes(false)) return false;
  return answers.includes(null) ? null : true;
}
const not = (answer: boolean | null) => (answer === null ? null : !answer);

function meets(row: BoardRow, entry: Entry): boolean | null {
  if (isGroup(entry)) {
    const answers = entry.conditions.map((c) => meets(row, c));
    return entry.operator === 'OR' ? not(every(answers.map(not))) : every(answers);
  }
  if (isChecked(entry.field)) {
    if (row.org.archived === true) return false; // never checked, so neither yes nor no
    const answer = checkedAnswer(entry.field, row);
    return answer === null ? null : answer === yesNoValue(entry.value);
  }
  const chosen = valuesOf(entry).includes(statusOf(row));
  return entry.operator === 'notEquals' || entry.operator === 'notIn' ? !chosen : chosen;
}

/** Name, primary contact and its email. The contact is part of the check. */
function found(row: BoardRow, search: string): boolean | null {
  const q = search.trim().toLowerCase();
  if (!q || row.org.name.toLowerCase().includes(q)) return true;
  if (row.state !== 'ready') return null;
  const contact = row.readiness?.account.primaryContact;
  return [contact?.name, contact?.email].some((text) => text?.toLowerCase().includes(q));
}

/** Whether the row belongs in the list; null when only its missing check could say. For a filter that `boardFilterSupports` takes. */
export function boardVerdict(row: BoardRow, { filter, search }: Query): boolean | null {
  return every([found(row, search), filter === null ? true : meets(row, filter)]);
}

/** Whether the filter takes archived organizations in, also by leaving others out. They are read only then. */
export function wantsArchived(entry: Entry | null): boolean {
  if (entry === null) return false;
  if (isGroup(entry)) return entry.conditions.some(wantsArchived);
  if (entry.field !== 'status') return false;
  const without = entry.operator === 'notEquals' || entry.operator === 'notIn';
  return valuesOf(entry).includes('archived') !== without;
}

/**
 * The statuses the filter positively asks for (equals/in), minus the board's
 * default visible set (active/trial) and the derived `archived` state (which
 * `wantsArchived` handles through its own read). Non-empty means the list read
 * must carry them: the partner's accessible set covers active/trial only, so a
 * suspended (or churned/offboarding) row is otherwise invisible and its filter
 * chip matches nothing. Mirrors `wantsArchived`.
 */
export function extraStatuses(entry: Entry | null): string[] {
  if (entry === null) return [];
  if (isGroup(entry)) return entry.conditions.flatMap(extraStatuses);
  if (entry.field !== 'status') return [];
  if (entry.operator !== 'equals' && entry.operator !== 'in') return [];
  return [...new Set(valuesOf(entry).filter((value): value is string => typeof value === 'string' && value !== 'active' && value !== 'trial' && value !== 'archived'))];
}

// ---- links from before the list had the shared address form ----

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OLD_SORTS: Record<string, string> = { manual: 'order.asc', name: 'name.asc', tickets: 'tickets.desc' };

/**
 * `#lens=…&filter=…&sort=name&q=…` in today's form, and `#<uuid>`, which names one organization to
 * show. `null`: the address is in today's form already.
 */
export function readOldBoardHash(hash: string): { hash: string; organizationId?: string } | null {
  const raw = hash.replace(/^#/, '');
  if (UUID_RE.test(raw)) return { hash: '', organizationId: raw.toLowerCase() };
  const params = new URLSearchParams(raw);
  const filter = params.get('filter');
  const sort = params.get('sort');
  const oldSort = sort !== null && Object.hasOwn(OLD_SORTS, sort) ? OLD_SORTS[sort]! : null;
  if (filter === null && !params.has('lens') && oldSort === null) return null;
  const owned: Record<string, string[] | null> = { lens: null, filter: null };
  if (oldSort !== null) owned.sort = [oldSort];
  if (filter !== null && !params.has('filters')) {
    let condition: FilterCondition | null = null;
    if (isChecked(filter)) condition = { field: filter, operator: 'equals', value: true };
    else if (filter === 'trial' || filter === 'archived') condition = { field: 'status', operator: 'equals', value: filter };
    if (condition) owned.filters = [encodeListFilter({ operator: 'AND', conditions: [condition] })];
  }
  return { hash: writeHashKeys(hash, owned, []) };
}
