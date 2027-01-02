import type { FilterCondition, FilterConditionGroup, FilterOperator, FilterValue } from '../types/filters';
import { REPORT_ROW_FIELDS } from './fields';
import type { ReportRowField, ReportSelectionType } from './types';

/** Most characters of the text: it stands in the head of every document, and an Excel cell holds 32,767. */
export const MAX_REPORT_FILTER_WORDS = 2_000;
const SHORTENED = '… (shortened)';

const OPERATOR_WORDS: Record<FilterOperator, string> = {
  equals: 'is',
  notEquals: 'is not',
  greaterThan: 'is greater than',
  greaterThanOrEquals: 'is at least',
  lessThan: 'is less than',
  lessThanOrEquals: 'is at most',
  below: 'is below',
  atLeast: 'is at least',
  contains: 'contains',
  notContains: 'does not contain',
  startsWith: 'starts with',
  endsWith: 'ends with',
  matches: 'matches',
  in: 'is',
  notIn: 'is not',
  hasAny: 'has any of',
  hasAll: 'has all of',
  isEmpty: 'is empty',
  isNotEmpty: 'is not empty',
  isNull: 'has no value',
  isNotNull: 'has a value',
  before: 'is before',
  after: 'is after',
  between: 'is between',
  withinLast: 'is within the last',
  notWithinLast: 'is not within the last',
};

const NO_VALUE: ReadonlySet<FilterOperator> = new Set(['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty']);

/** Closed values that read better in another form than the stored one. */
const VALUE_WORDS: ReadonlyMap<unknown, string> = new Map([['windows', 'Windows'], ['macos', 'macOS'], ['linux', 'Linux']]);

function single(field: ReportRowField | undefined, value: unknown): string {
  switch (field?.type) {
    case 'boolean':
      return value === true ? 'yes' : 'no';
    case 'number':
    case 'date':
      return String(value);
    case 'enum':
      return VALUE_WORDS.get(value) ?? String(value);
    case 'datetime':
      return `${String(value).replace('T', ' ').replace(/(?::00)?(?:\.0+)?Z$/, '')} UTC`;
    default:
      // In quotes, and with none inside, so that a value cannot read as a part of the sentence.
      return `"${String(value).replace(/\s+/g, ' ').replaceAll('"', "'")}"`;
  }
}

function valueWords(field: ReportRowField | undefined, value: FilterValue): string {
  if (Array.isArray(value)) {
    const words = value.map((entry) => single(field, entry));
    return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
  }
  if (typeof value === 'object' && 'from' in value) return `${single(field, value.from)} and ${single(field, value.to)}`;
  if (typeof value === 'object' && 'amount' in value) {
    return `${value.amount} ${value.amount === 1 ? value.unit.slice(0, -1) : value.unit}`;
  }
  return single(field, value);
}

function conditionWords(fields: readonly ReportRowField[], condition: FilterCondition): string {
  const field = fields.find((candidate) => candidate.key === condition.field);
  const start = `${field?.label ?? condition.field} ${OPERATOR_WORDS[condition.operator]}`;
  return NO_VALUE.has(condition.operator) ? start : `${start} ${valueWords(field, condition.value)}`;
}

function groupWords(fields: readonly ReportRowField[], group: FilterConditionGroup): string {
  return group.conditions
    .map((entry) => ('conditions' in entry ? `(${groupWords(fields, entry)})` : conditionWords(fields, entry)))
    .join(group.operator === 'OR' ? ', or ' : ', and ');
}

/**
 * A report's filter as one English line, for the documents of a run: the PDF,
 * the email and the CSV and Excel files print the same words. They are stored
 * with the run, so an old run never shows the filter of today.
 *
 * `filter` is one that `parseReportSelection` returned for `type`. A text
 * longer than `MAX_REPORT_FILTER_WORDS` is cut, and ends by saying so.
 */
export function reportFilterText(type: ReportSelectionType, filter: FilterConditionGroup): string {
  const text = groupWords(REPORT_ROW_FIELDS[type], filter);
  if (text.length <= MAX_REPORT_FILTER_WORDS) return text;
  // `\p{Cs}`: the first half of a character that the cut went through.
  return text.slice(0, MAX_REPORT_FILTER_WORDS - SHORTENED.length).replace(/\p{Cs}$/u, '') + SHORTENED;
}

/** The line a document carries for the filter of its report. */
export function reportFilterNotes(filterText: string | undefined): string[] {
  return filterText ? [`Filter: ${filterText}`] : [];
}
