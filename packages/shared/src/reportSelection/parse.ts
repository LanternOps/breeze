import type { FilterCondition, FilterConditionGroup, FilterValue } from '../types/filters';
import { checkFilterBounds } from '../validators/filterBounds';
import { filterConditionGroupSchema } from '../validators/filters';
import { REPORT_ROW_FIELDS } from './fields';
import { isReportSelectionType, type ReportRowField, type ReportSelection } from './types';

/** Most conditions in one report filter, nested groups included. */
export const MAX_REPORT_FILTER_CONDITIONS = 50;
/** Most values of one "is any of" condition. */
export const MAX_REPORT_FILTER_LIST_VALUES = 100;
/** Most characters of one text value. */
export const MAX_REPORT_FILTER_TEXT = 500;
/** Largest amount of a "within the last" window. */
export const MAX_REPORT_FILTER_AMOUNT = 3650;

/** What is wrong, and where; `path` starts inside `selection`. */
export type ReportSelectionIssue = { path: (string | number)[]; message: string };

type Path = ReportSelectionIssue['path'];
type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

const SELECTION_KEYS: ReadonlySet<string> = new Set(['version', 'filter', 'columns']);

const quote = (text: string): string => `"${text.length > 60 ? `${text.slice(0, 60)}…` : text}"`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** `value` inside `node` at `path`; undefined where there is none. */
const at = (node: unknown, path: Path): unknown =>
  path.reduce<unknown>((inner, key) => (inner as Record<string | number, unknown> | undefined)?.[key], node);
const TOO_MANY_CONDITIONS = `A report filter may hold at most ${MAX_REPORT_FILTER_CONDITIONS} conditions.`;
const WINDOW_MESSAGE = `Give a whole number from 1 to ${MAX_REPORT_FILTER_AMOUNT} and a unit.`;
const refuse = (message: string): { ok: false; message: string } => ({ ok: false, message });

// ---------------------------------------------------------------------------
// The shape
// ---------------------------------------------------------------------------

type SchemaIssue = { code?: string; path: PropertyKey[]; message: string; errors?: SchemaIssue[][] };

/**
 * The schema's issues with the path of the condition itself. An entry of a
 * group is a union (a condition or a group), and the schema reports a union
 * at the outermost entry; this follows the branch the entry was meant as.
 */
function shapeIssues(issues: readonly SchemaIssue[], node: unknown, base: Path): ReportSelectionIssue[] {
  return issues.flatMap((issue) => {
    const path = [...base, ...(issue.path as Path)];
    // The schema may name a part of a value; the value is what a person can change.
    const valueAt = issue.path.indexOf('value');
    if (valueAt !== -1) {
      const operator = at(node, [...(issue.path as Path).slice(0, valueAt), 'operator']);
      const window = operator === 'withinLast' || operator === 'notWithinLast';
      return [{ path: path.slice(0, base.length + valueAt + 1), message: window ? WINDOW_MESSAGE : 'This value cannot be read.' }];
    }
    if (issue.code !== 'invalid_union' || !issue.errors) return [{ path, message: issue.message }];
    const entry = at(node, issue.path as Path);
    const branch = issue.errors[isRecord(entry) && 'conditions' in entry ? 1 : 0] ?? [];
    return shapeIssues(branch, entry, path);
  });
}

const CONDITION_KEYS: ReadonlySet<string> = new Set(['field', 'operator', 'value']);
const GROUP_KEYS: ReadonlySet<string> = new Set(['operator', 'conditions']);

/**
 * The keys of a readable filter that no condition or group has. The schema
 * leaves them out without a word, and a filter that lost a part (`negate`, or
 * the group half of an entry that is both) matches other rows than it says.
 */
function unknownKeys(group: { conditions: unknown[] }, base: Path): ReportSelectionIssue[] {
  const extra = (node: object, known: ReadonlySet<string>, path: Path) => Object.keys(node)
    .filter((key) => !known.has(key))
    .map((key) => ({ path: [...path, key], message: `A filter has no key ${quote(key)} here.` }));
  return [
    ...extra(group, GROUP_KEYS, base),
    ...group.conditions.flatMap((entry, index) => {
      const path = [...base, 'conditions', index];
      const node = entry as { operator: string; conditions: unknown[] };
      return node.operator === 'AND' || node.operator === 'OR' ? unknownKeys(node, path) : extra(node, CONDITION_KEYS, path);
    }),
  ];
}

// ---------------------------------------------------------------------------
// The value
// ---------------------------------------------------------------------------

/** NUL and half of a character: the stored config (`jsonb`) cannot hold them. */
const UNSTORABLE = /\0|\p{Cs}/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/** Whether a text is a day of the calendar: 2026-02-31 is none, and nor is a day of the year 0. */
function isRealDay(text: string): boolean {
  if (!DAY.test(text) || text.startsWith('0000')) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/** The instant as a UTC ISO text; null when the text names none. Without a zone it is UTC, as the web reads it. */
function utcInstant(text: string): string | null {
  const match = DATE_TIME.exec(DAY.test(text) ? `${text}T00:00` : text);
  if (!match || !isRealDay(match[1]!)) return null;
  const digits = (match[3] ?? 'Z').toUpperCase().replace(':', '');
  const zone = digits === 'Z' ? 'Z' : `${digits.slice(0, 3)}:${digits.slice(3) || '00'}`;
  const date = new Date(`${match[1]}T${match[2]}${zone}`);
  if (Number.isNaN(date.getTime())) return null;
  // An offset can move the instant out of the years a stored text can name.
  const iso = date.toISOString();
  return isRealDay(iso.slice(0, 10)) ? iso : null;
}

/** One value of a field, as it is stored. */
function single(field: ReportRowField, value: unknown): Checked<string | number | boolean> {
  switch (field.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? { ok: true, value } : refuse('Give a number.');
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : refuse('Give true or false.');
    case 'enum':
      return typeof value === 'string' && field.enumValues?.includes(value)
        ? { ok: true, value }
        : refuse(`Give one of: ${(field.enumValues ?? []).join(', ')}.`);
    case 'date':
      return typeof value === 'string' && isRealDay(value) ? { ok: true, value } : refuse('Give a real day as YYYY-MM-DD.');
    case 'datetime': {
      const instant = typeof value === 'string' ? utcInstant(value) : null;
      return instant ? { ok: true, value: instant } : refuse('Give a real day as YYYY-MM-DD, or an ISO date and time.');
    }
    case 'string':
    case 'array':
      if (typeof value !== 'string' || value.trim() === '') return refuse('Give a text.');
      if (UNSTORABLE.test(value)) return refuse('The text has a character that cannot be stored.');
      return value.length <= MAX_REPORT_FILTER_TEXT
        ? { ok: true, value }
        : refuse(`A text may have at most ${MAX_REPORT_FILTER_TEXT} characters.`);
  }
}

function checkValue(field: ReportRowField, { operator, value }: FilterCondition): Checked<FilterValue> {
  switch (operator) {
    case 'isNull':
    case 'isNotNull':
    case 'isEmpty':
    case 'isNotEmpty':
      return { ok: true, value: '' };
    case 'in':
    case 'notIn': {
      if (!Array.isArray(value) || value.length === 0) return refuse('Give at least one value.');
      if (value.length > MAX_REPORT_FILTER_LIST_VALUES) return refuse(`Give at most ${MAX_REPORT_FILTER_LIST_VALUES} values.`);
      const values: (string | number | boolean)[] = [];
      for (const entry of value) {
        const checked = single(field, entry);
        if (!checked.ok) return checked;
        values.push(checked.value);
      }
      return { ok: true, value: values as string[] };
    }
    case 'between': {
      const range: Record<string, unknown> = isRecord(value) ? value : {};
      const from = single(field, range.from);
      if (!from.ok) return refuse(`From: ${from.message}`);
      const to = single(field, range.to);
      if (!to.ok) return refuse(`To: ${to.message}`);
      // Days and UTC instants of one length: the order of the texts is the order in time.
      return from.value <= to.value
        ? { ok: true, value: { from: from.value as string, to: to.value as string } }
        : refuse('The range ends before it starts.');
    }
    case 'withinLast':
    case 'notWithinLast': {
      // The schema has read the unit.
      if (!isRecord(value) || !('amount' in value)) return refuse(WINDOW_MESSAGE);
      const { amount, unit } = value as Extract<FilterValue, { amount: number }>;
      return Number.isInteger(amount) && amount >= 1 && amount <= MAX_REPORT_FILTER_AMOUNT
        ? { ok: true, value: { amount, unit } }
        : refuse(WINDOW_MESSAGE);
    }
    default:
      return single(field, value);
  }
}

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

function countConditions(group: FilterConditionGroup): number {
  return group.conditions.reduce((n, entry) => n + ('conditions' in entry ? countConditions(entry) : 1), 0);
}

function checkGroup(
  group: FilterConditionGroup, fields: readonly ReportRowField[], base: Path, issues: ReportSelectionIssue[],
): FilterConditionGroup {
  return {
    operator: group.operator,
    conditions: group.conditions.map((entry, index) => {
      const path = [...base, 'conditions', index];
      if ('conditions' in entry) return checkGroup(entry, fields, path, issues);
      const field = fields.find((candidate) => candidate.filterable && candidate.key === entry.field);
      if (!field) {
        issues.push({ path: [...path, 'field'], message: `This report cannot be filtered by ${quote(entry.field)}.` });
        return entry;
      }
      if (!field.operators.includes(entry.operator)) {
        issues.push({
          path: [...path, 'operator'],
          message: `${field.label} does not take ${quote(entry.operator)}. It takes: ${field.operators.join(', ')}.`,
        });
        return entry;
      }
      const checked = checkValue(field, entry);
      if (!checked.ok) {
        issues.push({ path: [...path, 'value'], message: `${field.label}: ${checked.message}` });
        return entry;
      }
      return { field: entry.field, operator: entry.operator, value: checked.value };
    }),
  };
}

function checkFilter(raw: unknown, fields: readonly ReportRowField[], issues: ReportSelectionIssue[]): FilterConditionGroup | undefined {
  // Before any recursive walk of it.
  const bounds = checkFilterBounds(raw);
  if (bounds) {
    issues.push({ path: ['filter'], message: bounds.kind === 'conditions' ? TOO_MANY_CONDITIONS : bounds.message });
    return undefined;
  }
  const shape = filterConditionGroupSchema.safeParse(raw);
  if (!shape.success) {
    const found = shapeIssues(shape.error.issues as SchemaIssue[], raw, ['filter']);
    // A refused filter is never without an issue: that would read as "no filter".
    issues.push(...(found.length > 0 ? found : [{ path: ['filter'], message: 'This filter cannot be read.' }]));
    return undefined;
  }
  const lost = unknownKeys(raw as { conditions: unknown[] }, ['filter']);
  if (lost.length > 0) {
    issues.push(...lost);
    return undefined;
  }
  const group = shape.data as FilterConditionGroup;
  if (countConditions(group) > MAX_REPORT_FILTER_CONDITIONS) {
    issues.push({ path: ['filter'], message: TOO_MANY_CONDITIONS });
    return undefined;
  }
  return checkGroup(group, fields, ['filter'], issues);
}

function checkColumns(raw: unknown, fields: readonly ReportRowField[], issues: ReportSelectionIssue[]): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    issues.push({ path: ['columns'], message: 'Give at least one column.' });
    return undefined;
  }
  const chosen: string[] = [];
  for (const [index, key] of raw.entries()) {
    // The first problem is enough: the list has no upper bound of its own.
    if (typeof key !== 'string') {
      issues.push({ path: ['columns', index], message: 'A column is named by a text.' });
      return undefined;
    }
    if (!fields.some((field) => field.key === key)) {
      issues.push({ path: ['columns', index], message: `This report has no column ${quote(key)}.` });
      return undefined;
    }
    if (chosen.includes(key)) {
      issues.push({ path: ['columns', index], message: `The column ${quote(key)} is listed twice.` });
      return undefined;
    }
    chosen.push(key);
  }
  return chosen;
}

/**
 * Reads a `config.selection` for a report type. The selection it returns is
 * the one to store and to run: instants are UTC texts, and a condition holds
 * nothing but its field, operator and value. Reading a returned selection
 * again gives the same one. Nothing is ever dropped or read as "no filter".
 */
export function parseReportSelection(
  type: string,
  raw: unknown,
): { ok: true; selection: ReportSelection } | { ok: false; issues: ReportSelectionIssue[] } {
  const no = (path: Path, message: string) => ({ ok: false as const, issues: [{ path, message }] });

  if (!isReportSelectionType(type)) return no([], 'This report type does not take a selection.');
  if (!isRecord(raw)) return no([], 'A selection is an object.');
  const unknownKey = Object.keys(raw).find((key) => !SELECTION_KEYS.has(key));
  if (unknownKey !== undefined) return no([unknownKey], `A selection has no key ${quote(unknownKey)}.`);
  if (raw.version !== 1) return no(['version'], 'The version of a selection is 1.');
  if (raw.filter === undefined && raw.columns === undefined) return no([], 'A selection holds a filter, columns or both.');

  const fields = REPORT_ROW_FIELDS[type];
  const issues: ReportSelectionIssue[] = [];
  const filter = raw.filter === undefined ? undefined : checkFilter(raw.filter, fields, issues);
  const columns = raw.columns === undefined ? undefined : checkColumns(raw.columns, fields, issues);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, selection: { version: 1, ...(filter && { filter }), ...(columns && { columns }) } };
}
