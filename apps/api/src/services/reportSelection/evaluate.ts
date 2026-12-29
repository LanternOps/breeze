import type {
  FilterCondition, FilterConditionGroup, FilterOperator, FilterValue, ReportRowField,
} from '@breeze/shared';

/**
 * What a report's own filter means, asked of finished rows.
 *
 * The definition is the Devices list's SQL (`applyOperator` in
 * `filterEngine.ts`); `reportFilterParity.integration.test.ts` holds the two
 * together. The four operators of a list of texts exist only here.
 *
 * Pure: rows go in, a yes or no comes out. `now` is given, all calendar
 * arithmetic is in UTC, and no name of an organization or a site is known.
 * What cannot be read throws, in the filter and in a row alike; it is never
 * "no match", and never "no filter".
 *
 * One limit: a row holds an instant to the millisecond, Postgres to the
 * microsecond. Within the same millisecond as a condition's edge the two can
 * differ.
 */

type Row = Record<string, unknown>;
type TimeUnit = Extract<FilterValue, { amount: number }>['unit'];
type RowTest = (row: Row) => boolean;
/** A test of a value that is there. */
type ValueTest = (value: unknown) => boolean;

/** Names the field and what was expected. Never the value: it can be a customer's. */
export class UnreadableReportRowError extends Error {}

const unreadable = (key: string, expected: string): never => {
  throw new UnreadableReportRowError(`A row of the report has no readable ${key}: expected ${expected}.`);
};

/** Throws unless the row holds every published key; a missing value is `null`, never an absent key. */
export function assertPublishedKeys(row: Row, fields: readonly ReportRowField[]): void {
  for (const { key } of fields) {
    if (row[key] === undefined) unreadable(key, 'every column of the report');
  }
}

// ---------------------------------------------------------------------------
// Reading a value
// ---------------------------------------------------------------------------

/**
 * Lower case as `ILIKE` folds it: letter by letter. `toLowerCase` reads two
 * letters by more than themselves: a capital sigma by its place in the word,
 * and a dotted capital I as two characters.
 */
const fold = (text: string): string =>
  (/[\u0130\u03A3]/.test(text) ? text.replace(/\u0130/g, 'i').replace(/\u03A3/g, '\u03C3') : text).toLowerCase();

const INSTANT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:(Z)|([+-]\d{2}):?(\d{2})?)?)?$/i;

/** Milliseconds of a `Date` or its text. Without a zone it is UTC, a day is its midnight; null when it names no time. */
function instantOf(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  const match = typeof value === 'string' ? INSTANT.exec(value) : null;
  if (!match) return null;
  const [, day, time = '00:00', , offsetHours, offsetMinutes = '00'] = match;
  const midnight = new Date(`${day}T00:00:00Z`);
  // 31 February would roll over into March.
  if (Number.isNaN(midnight.getTime()) || !midnight.toISOString().startsWith(day!)) return null;
  const ms = Date.parse(`${day}T${time}${offsetHours ? `${offsetHours}:${offsetMinutes}` : 'Z'}`);
  return Number.isNaN(ms) ? null : ms;
}

/** How a field type's values are read, from a row and from a condition alike; null when unreadable. */
const READERS = {
  string: { expected: 'a text', read: (value: unknown) => (typeof value === 'string' ? value : null) },
  number: { expected: 'a number', read: (value: unknown) => (typeof value === 'number' && !Number.isNaN(value) ? value : null) },
  boolean: { expected: 'true or false', read: (value: unknown) => (typeof value === 'boolean' ? value : null) },
  date: { expected: 'a day or a time', read: instantOf },
  array: {
    expected: 'a list of texts',
    read: (value: unknown) => (Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? (value as string[]) : null),
  },
};

const readerOf = (field: ReportRowField): { expected: string; read: (value: unknown) => string | number | boolean | string[] | null } => {
  switch (field.type) {
    case 'enum': return READERS.string;
    case 'datetime': return READERS.date;
    default: return READERS[field.type];
  }
};

// ---------------------------------------------------------------------------
// One condition
// ---------------------------------------------------------------------------

const refuse = (condition: Pick<FilterCondition, 'field' | 'operator'>, why: string): never => {
  throw new Error(`This report filter cannot be applied: ${condition.field} ${condition.operator} ${why}.`);
};

const UNIT_MS: Record<Exclude<TimeUnit, 'months'>, number> = {
  minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 604_800_000,
};

/** The first instant of a window. A month back from the 31st ends on the last day of a shorter month. */
function windowStart(now: Date, amount: number, unit: TimeUnit): number {
  if (unit !== 'months') return now.getTime() - amount * UNIT_MS[unit];
  const start = new Date(now);
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - amount);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(now.getUTCDate(), lastDay));
  return start.getTime();
}

const record = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});

/** The test of a value that is there; the row's value is read by the field's reader first. */
function valueTest(condition: FilterCondition, field: ReportRowField, now: Date): ValueTest {
  const { operator } = condition;
  // A list is asked for a text.
  const { expected, read } = field.type === 'array' ? READERS.string : readerOf(field);
  const one = (value: unknown) => {
    // Postgres refuses a value its closed set does not have.
    if (field.type === 'enum' && !field.enumValues?.includes(value as string)) return refuse(condition, 'takes a value of its closed set');
    return read(value) ?? refuse(condition, `takes ${expected}`);
  };
  const text = () => fold(READERS.string.read(condition.value) ?? refuse(condition, 'takes a text'));
  const set = () => {
    if (!Array.isArray(condition.value) || condition.value.length === 0) return refuse(condition, 'takes at least one value');
    return new Set<unknown>((condition.value as unknown[]).map(one));
  };
  const ordered = (test: (value: number | string, bound: number | string) => boolean): ValueTest => {
    const bound = one(condition.value) as number;
    return (value) => test(value as number, bound);
  };
  const since = () => {
    const { amount, unit } = record(condition.value);
    if (!Number.isInteger(amount) || (amount as number) < 1) return refuse(condition, 'takes a whole number of at least 1');
    if (unit !== 'months' && !Object.hasOwn(UNIT_MS, String(unit))) return refuse(condition, 'takes a unit of time');
    return windowStart(now, amount as number, unit as TimeUnit);
  };

  switch (operator) {
    case 'equals': { const wanted = one(condition.value); return (value) => value === wanted; }
    case 'notEquals': { const wanted = one(condition.value); return (value) => value !== wanted; }
    case 'in': { const wanted = set(); return (value) => wanted.has(value); }
    case 'notIn': { const wanted = set(); return (value) => !wanted.has(value); }
    case 'contains': {
      const part = text();
      return field.type === 'array'
        ? (value) => (value as string[]).some((entry) => fold(entry).includes(part))
        : (value) => fold(value as string).includes(part);
    }
    case 'notContains': {
      const part = text();
      return field.type === 'array'
        ? (value) => !(value as string[]).some((entry) => fold(entry).includes(part))
        : (value) => !fold(value as string).includes(part);
    }
    case 'startsWith': { const part = text(); return (value) => fold(value as string).startsWith(part); }
    case 'endsWith': { const part = text(); return (value) => fold(value as string).endsWith(part); }
    case 'greaterThan':
    case 'after': return ordered((value, bound) => value > bound);
    case 'greaterThanOrEquals': return ordered((value, bound) => value >= bound);
    case 'lessThan':
    case 'before': return ordered((value, bound) => value < bound);
    case 'lessThanOrEquals': return ordered((value, bound) => value <= bound);
    case 'between': {
      const range = record(condition.value);
      const [from, to] = [one(range.from), one(range.to)];
      return (value) => (value as number) >= (from as number) && (value as number) <= (to as number);
    }
    case 'withinLast': { const start = since(); return (value) => (value as number) >= start; }
    case 'notWithinLast': { const start = since(); return (value) => (value as number) < start; }
    case 'isEmpty': return (value) => (value as string[]).length === 0;
    case 'isNotEmpty': return (value) => (value as string[]).length > 0;
    default: return refuse(condition, 'has no meaning for a report');
  }
}

const MISSING_OPERATORS: readonly FilterOperator[] = ['isNull', 'isNotNull'];

function compileCondition(condition: FilterCondition, fields: readonly ReportRowField[], now: Date): RowTest {
  const field = fields.find((candidate) => candidate.filterable && candidate.key === condition.field);
  if (!field) return refuse(condition, 'names no field this report can be filtered by');
  if (!field.operators.includes(condition.operator)) return refuse(condition, 'is not offered by this field');
  const { key } = field;
  if (MISSING_OPERATORS.includes(condition.operator)) {
    const wanted = condition.operator === 'isNull';
    return (row) => (row[key] === null) === wanted;
  }

  const { expected, read } = readerOf(field);
  const test = valueTest(condition, field, now);
  return (row) => {
    const raw = row[key];
    // As in SQL, a missing value matches no operator, the negative ones included.
    if (raw === null) return false;
    return test(read(raw) ?? unreadable(key, expected));
  };
}

function compileGroup(group: FilterConditionGroup, fields: readonly ReportRowField[], now: Date): RowTest {
  if (group.operator !== 'AND' && group.operator !== 'OR') throw new Error('This report filter cannot be applied: a group joins with AND or OR.');
  // An empty group is true for every row: that would be "no filter".
  if (group.conditions.length === 0) throw new Error('This report filter cannot be applied: a group holds no condition.');
  const tests = group.conditions.map((entry) =>
    ('conditions' in entry ? compileGroup(entry, fields, now) : compileCondition(entry, fields, now)));
  return group.operator === 'AND'
    ? (row) => tests.every((test) => test(row))
    : (row) => tests.some((test) => test(row));
}

/**
 * The filter as a test of one row, read once for the whole report. `fields`
 * is the type's published list; the test throws for a row that lacks one of
 * its keys, whether or not the filter names it.
 */
export function compileReportFilter(
  filter: FilterConditionGroup, fields: readonly ReportRowField[], now: Date,
): (row: Record<string, unknown>) => boolean {
  if (Number.isNaN(now.getTime())) throw new Error('This report filter cannot be applied: now is no time.');
  const matches = compileGroup(filter, fields, now);
  return (row) => {
    assertPublishedKeys(row, fields);
    return matches(row);
  };
}
