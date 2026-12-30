/**
 * The values an assistant may put in a device group rule, as an allowlist.
 *
 * For each field in the filter catalog and each operator the catalog offers
 * for it, this names the value shapes the filter engine (`filterEngine.ts`,
 * `buildConditionSQL` and `applyOperator`) reads as written, and the words an
 * approver is shown for each. A value outside the allowlist is not shown: the
 * rule text marks it, the rule is not renderable, and the tool's input schema
 * refuses it before an approval is filed. A field with no entry here is
 * refused for every operator and value.
 *
 * Where the engine reads a value in a way of its own that is kept (yes/no for
 * a device state, a text match in any letter case, a software version compared
 * number by number, a network field checked interface by interface, group
 * membership, a negative condition that a device with no value does not
 * match), the words say what runs. A value the database would refuse for the
 * field's column (a fraction for a whole-number column, a number out of its
 * range) is not accepted.
 *
 * Nothing here changes how a stored rule is evaluated or what the REST routes
 * accept.
 */
import { deviceFactField, type DeviceFactField } from '@breeze/shared';
import type { FilterFieldDefinition } from '@breeze/shared/types/filters';
import { getCustomFieldKey, getFieldDefinition } from './filterFieldCatalog';

/**
 * Control (Cc), format (Cf), line (Zl) and paragraph (Zp) separators, and
 * spaces (Zs): invisible, they break a line, or they look like another space.
 * The ordinary space (U+0020) is kept.
 */
const INVISIBLE_OR_BREAK = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}]/gu;

/** Shows the characters `INVISIBLE_OR_BREAK` names, other than U+0020, as `\uXXXX` escapes. */
export function escapeInvisible(text: string): string {
  return text.replace(INVISIBLE_OR_BREAK, (char) => {
    if (char === ' ') return char;
    const code = char.codePointAt(0)!;
    const hex = code.toString(16).toUpperCase();
    return code > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`;
  });
}

/** JSON-quoted, with the characters `escapeInvisible` names shown as escapes. */
export function quoted(text: string): string {
  return escapeInvisible(JSON.stringify(text));
}

/** The keys of an object value `applyOperator` reads, by operator. No other operator reads an object value there. */
export const OPERATOR_OBJECT_VALUE_KEYS: Readonly<Record<string, readonly string[]>> = {
  between: ['from', 'to'],
  withinLast: ['amount', 'unit'],
  notWithinLast: ['amount', 'unit'],
};

/** The keys of a software version value, the only object value the engine reads outside `applyOperator`. */
export const SOFTWARE_VERSION_VALUE_KEYS: readonly string[] = ['name', 'version'];

/**
 * A software version the engine compares in full: numbers separated by dots,
 * with an optional leading `v` that it drops (`normalizeSoftwareVersion` and
 * `softwareVersionKeySql` compare only this leading part of a version).
 */
export const FULLY_COMPARED_SOFTWARE_VERSION = /^[vV]?(\d+(?:\.\d+)*)$/;

/** Longest software name and version the engine reads (`softwareVersionValueSchema`). */
const MAX_SOFTWARE_NAME = 500;
const MAX_SOFTWARE_VERSION = 100;

/**
 * A date, or a date and time in UTC, as the database reads it against the
 * device time columns (which hold UTC times with no zone). An offset other
 * than `Z` is not accepted: the database drops it against these columns.
 */
export const RULE_DATE_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?Z)?$/;

/** The instant a date text names, in microseconds since 1970, or null when it is not a real date and time. */
function ruleDateInstant(text: string): number | null {
  const match = RULE_DATE_TEXT.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
    || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second) return null;
  const micros = Number((match[7] ?? '').padEnd(6, '0'));
  return date.getTime() * 1000 + micros;
}

/** True when the text is a date (or UTC date and time) the database reads as written. */
export function isRuleDateText(text: string): boolean {
  return ruleDateInstant(text) !== null;
}

const RELATIVE_UNITS = ['minutes', 'hours', 'days', 'weeks', 'months'] as const;

/** UUID text, as the database reads a uuid. */
const UUID_TEXT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** How the engine compares a field. */
export type RuleFieldKind =
  | 'text' | 'networkText' | 'id' | 'groupId' | 'enum' | 'number' | 'dayCount' | 'boolean' | 'polarity' | 'datetime'
  | 'tags' | 'workloadRuntimes' | 'softwareInstalled' | 'softwareNotInstalled' | 'softwareVendor' | 'softwareVersion';

/**
 * The kind of every catalog field. A catalog field missing here is refused
 * outright; `deviceGroupRuleValues.test.ts` fails until it is added.
 */
const FIELD_KINDS: Readonly<Record<string, RuleFieldKind>> = {
  hostname: 'text',
  displayName: 'text',
  status: 'enum',
  agentVersion: 'text',
  helperVersion: 'text',
  enrolledAt: 'datetime',
  lastSeenAt: 'datetime',
  tags: 'tags',
  deviceRole: 'enum',
  deviceFunction: 'enum',
  lastUser: 'text',
  isHeadless: 'boolean',
  hostsWorkloads: 'boolean',
  workloadRuntimes: 'workloadRuntimes',
  uptimeSeconds: 'number',
  watchdogStatus: 'enum',
  quarantinedAt: 'datetime',
  lastSeenIp: 'text',
  osType: 'enum',
  osVersion: 'text',
  osBuild: 'text',
  architecture: 'enum',
  'hardware.manufacturer': 'text',
  'hardware.model': 'text',
  'hardware.serialNumber': 'text',
  'hardware.cpuModel': 'text',
  'hardware.cpuCores': 'number',
  'hardware.ramTotalMb': 'number',
  'hardware.diskTotalGb': 'number',
  'hardware.gpuModel': 'text',
  'hardware.health': 'enum',
  'warranty.status': 'enum',
  'network.ipAddress': 'networkText',
  'network.publicIp': 'networkText',
  'network.macAddress': 'networkText',
  'metrics.cpuPercent': 'number',
  'metrics.ramPercent': 'number',
  'metrics.diskPercent': 'number',
  'software.installed': 'softwareInstalled',
  'software.notInstalled': 'softwareNotInstalled',
  'software.version': 'softwareVersion',
  'software.vendor': 'softwareVendor',
  'networkIsolation.active': 'polarity',
  'patches.pending': 'polarity',
  'alerts.critical': 'polarity',
  'system.rebootRequired': 'polarity',
  hasBrokenInstall: 'polarity',
  logShippingFailing: 'polarity',
  orgId: 'id',
  siteId: 'id',
  groupId: 'groupId',
  daysSinceLastSeen: 'dayCount',
  daysSinceEnrolled: 'dayCount',
};

/**
 * Fields a device can have no value for: the column can be null, or the value
 * is read from another row that a device may not have (the latest metrics
 * sample, the health report, a custom field value). A device with no hardware
 * row matches no `hardware.*` condition at all. A device with no value matches
 * no condition that compares one, so the words of a negative operator say so.
 */
const NO_VALUE: Readonly<Record<string, 'value' | 'hardware'>> = {
  displayName: 'value',
  helperVersion: 'value',
  lastUser: 'value',
  lastSeenIp: 'value',
  osBuild: 'value',
  deviceFunction: 'value',
  watchdogStatus: 'value',
  uptimeSeconds: 'value',
  lastSeenAt: 'value',
  quarantinedAt: 'value',
  daysSinceLastSeen: 'value',
  'hardware.health': 'value',
  'metrics.cpuPercent': 'value',
  'metrics.ramPercent': 'value',
  'metrics.diskPercent': 'value',
  'hardware.manufacturer': 'hardware',
  'hardware.model': 'hardware',
  'hardware.serialNumber': 'hardware',
  'hardware.cpuModel': 'hardware',
  'hardware.cpuCores': 'hardware',
  'hardware.ramTotalMb': 'hardware',
  'hardware.diskTotalGb': 'hardware',
  'hardware.gpuModel': 'hardware',
};

const NEGATIVE_NOTE = ' (a device with no value for this field does not match)';
const HARDWARE_NEGATIVE_NOTE = ' (a device with no value for this field, or with no hardware report, does not match)';
const HARDWARE_IS_NULL_NOTE = ' (a device with no hardware report does not match)';
/** Of a device fact, "is unknown" included: a report without the value is "is not", unlike the fields above. */
const FACT_NOTE = ' (a device that sent no report does not match)';
/** Of a fact whose "is not" leaves out a report without the value as well (`leavesOutUnknown`). */
const FACT_UNKNOWN_NOTE = ' (a device that sent no report, or a report without this value, does not match)';

/** Fields whose column holds whole numbers (Postgres `integer`). */
const INTEGER_FIELDS: ReadonlySet<string> = new Set(['uptimeSeconds', 'hardware.cpuCores', 'hardware.ramTotalMb', 'hardware.diskTotalGb']);

/** The kind of a field, or null when it has no allowlist entry. A custom field is compared as text; a device fact by its own type. */
export function ruleFieldKind(field: string): RuleFieldKind | null {
  if (getCustomFieldKey(field)) return 'text';
  if (Object.prototype.hasOwnProperty.call(FIELD_KINDS, field)) return FIELD_KINDS[field]!;
  const fact = deviceFactField(field);
  return fact ? (fact.type === 'string' ? 'text' : fact.type) : null;
}

/** A number a report can leave out ("is not 3"), and the one yes/no made from two such numbers. */
const leavesOutUnknown = (fact: DeviceFactField): boolean =>
  fact.key === 'onedrive.kfmProtected' || (fact.type === 'number' && fact.operators.includes('isNull'));

/** What a negative condition on a fact says of the devices it leaves out. */
function factNegativeNote(fact: DeviceFactField): string {
  if (fact.alwaysKnown) return '';
  return leavesOutUnknown(fact) ? FACT_UNKNOWN_NOTE : FACT_NOTE;
}

/* ------------------------------------------------------------------ values */

const ANY_CASE = '(any letter case)';

function nonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A plain object with exactly these keys. */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) return null;
  return value as Record<string, unknown>;
}

/** A list of one or more items, each passing `item`, in words; or null. */
function listText(value: unknown, item: (entry: unknown) => boolean): string | null {
  if (!Array.isArray(value) || value.length === 0 || !value.every(item)) return null;
  return `[${(value as string[]).map(quoted).join(', ')}]`;
}

function dateText(text: string): string {
  return text.includes('T') ? quoted(text) : `${quoted(text)} (00:00 UTC)`;
}

/** A condition's value read as the engine reads it: the words for the whole condition, or what it takes. */
type Reading = { text: string } | { expects: string };

interface ConditionContext {
  label: string;
  definition: FilterFieldDefinition;
  value: unknown;
  hasValue: boolean;
  /** Said after a negative operator's words when a device can have no value for the field. */
  negativeNote: string;
  /** Said after "is not set" when a device can have no row to hold the value. */
  isNullNote: string;
  /** The column holds whole numbers. */
  integer: boolean;
  /** A device fact, whose missing value is "unknown" and whose numbers are counts. */
  fact: boolean;
}

type OperatorRule = (context: ConditionContext) => Reading;

/** A negative operator: its words also say when a device with no value does not match. */
function negative(rule: OperatorRule): OperatorRule {
  return (context) => {
    const reading = rule(context);
    return 'text' in reading ? { text: `${reading.text}${context.negativeNote}` } : reading;
  };
}

function words(text: string | null, expects: string): Reading {
  return text === null ? { expects } : { text };
}

function valueless(phrase: string): OperatorRule {
  return ({ label, hasValue }) => (hasValue ? { expects: 'no value' } : { text: `${label} ${phrase}` });
}

function textScalar(phrase: string, suffix = ''): OperatorRule {
  return ({ label, value }) => words(nonEmptyText(value) ? `${label} ${phrase} ${quoted(value)}${suffix}` : null, 'a non-empty text');
}

function textList(phrase: string, item: (entry: unknown) => boolean = nonEmptyText, expects = 'a list of one or more non-empty texts'): OperatorRule {
  return ({ label, value }) => {
    const list = listText(value, item);
    return words(list === null ? null : `${label} ${phrase} ${list}`, expects);
  };
}

const isNull: OperatorRule = (context) => {
  const reading = valueless(context.fact ? 'is unknown' : 'is not set')(context);
  return 'text' in reading ? { text: `${reading.text}${context.isNullNote}` } : reading;
};

const isNotNull: OperatorRule = (context) => valueless(context.fact ? 'is known' : 'is set')(context);

const TEXT_RULES: Record<string, OperatorRule> = {
  equals: textScalar('is'),
  notEquals: negative(textScalar('is not')),
  contains: textScalar('contains', ` ${ANY_CASE}`),
  notContains: negative(textScalar('does not contain', ` ${ANY_CASE}`)),
  startsWith: textScalar('starts with', ` ${ANY_CASE}`),
  endsWith: textScalar('ends with', ` ${ANY_CASE}`),
  matches: textScalar('matches the regular expression'),
  in: textList('is one of'),
  notIn: negative(textList('is not one of')),
  isNull,
  isNotNull,
};

/**
 * A network field is compared over every interface row of the device: the
 * condition matches when any one interface matches. Only the operators whose
 * words can say that are listed; "is not", "does not contain", "is not one of"
 * and "is not set" would match a device through any other interface.
 */
function anyInterface(rule: OperatorRule): OperatorRule {
  return (context) => rule({ ...context, label: `Any network interface's ${context.label}` });
}

const NETWORK_TEXT_RULES: Record<string, OperatorRule> = {
  equals: anyInterface(TEXT_RULES.equals!),
  contains: anyInterface(TEXT_RULES.contains!),
  startsWith: anyInterface(TEXT_RULES.startsWith!),
  endsWith: anyInterface(TEXT_RULES.endsWith!),
  matches: anyInterface(TEXT_RULES.matches!),
  in: anyInterface(TEXT_RULES.in!),
  isNotNull: anyInterface(TEXT_RULES.isNotNull!),
};

const isUuid = (entry: unknown): boolean => typeof entry === 'string' && UUID_TEXT.test(entry);

function uuidScalar(phrase: string): OperatorRule {
  return ({ label, value }) => words(isUuid(value) ? `${label} ${phrase} ${quoted(value as string)}` : null, 'an id');
}

const ID_RULES: Record<string, OperatorRule> = {
  equals: uuidScalar('is'),
  in: textList('is one of', isUuid, 'a list of one or more ids'),
};

/** A device is in any number of groups: membership, and for the negative operators its whole negation. */
function membership(text: (shown: string) => string, list: boolean): OperatorRule {
  return ({ value }) => {
    const shown = list ? listText(value, isUuid) : isUuid(value) ? quoted(value as string) : null;
    return words(shown === null ? null : text(shown), list ? 'a list of one or more group ids' : 'a group id');
  };
}

const GROUP_ID_RULES: Record<string, OperatorRule> = {
  equals: membership((id) => `Is a member of the device group ${id}`, false),
  notEquals: membership((id) => `Is not a member of the device group ${id}`, false),
  in: membership((ids) => `Is a member of one of the device groups ${ids}`, true),
  notIn: membership((ids) => `Is a member of none of the device groups ${ids}`, true),
};

function enumScalar(phrase: string): OperatorRule {
  return ({ label, value, definition }) => {
    const known = definition.enumValues ?? [];
    return words(typeof value === 'string' && known.includes(value) ? `${label} ${phrase} ${quoted(value)}` : null, `one of ${known.join(', ')}`);
  };
}

function enumList(phrase: string): OperatorRule {
  return (context) => {
    const known = context.definition.enumValues ?? [];
    return textList(phrase, (entry) => typeof entry === 'string' && known.includes(entry), `a list of one or more of ${known.join(', ')}`)(context);
  };
}

const ENUM_RULES: Record<string, OperatorRule> = {
  equals: enumScalar('is'),
  notEquals: negative(enumScalar('is not')),
  in: enumList('is one of'),
  notIn: negative(enumList('is not one of')),
};

/** Postgres `integer` range. */
const INTEGER_MIN = -2147483648;
const INTEGER_MAX = 2147483647;
/**
 * Bounds on a number compared with a fractional value (a `real` metric, a
 * `numeric` day count): well inside `real`, which refuses a value larger than
 * about 3.4e38 or a non-zero value smaller than about 1.4e-45 in size.
 */
const FRACTION_LARGEST = 1e15;
const FRACTION_SMALLEST = 1e-15;

type NumberColumn = Pick<ConditionContext, 'integer' | 'fact'>;

/** A number the database reads as written against the field's column; a fact's count is 0 or more. */
function numberFits(value: unknown, { integer, fact }: NumberColumn): value is number {
  if (!finiteNumber(value)) return false;
  if (integer) return Number.isSafeInteger(value) && value >= (fact ? 0 : INTEGER_MIN) && value <= INTEGER_MAX;
  const size = Math.abs(value);
  return size <= FRACTION_LARGEST && (size === 0 || size >= FRACTION_SMALLEST);
}

function numberExpects({ integer, fact }: NumberColumn): string {
  return integer
    ? `a whole number from ${fact ? 0 : INTEGER_MIN} to ${INTEGER_MAX}`
    : `a number no larger than ${FRACTION_LARGEST} and, unless 0, no smaller than ${FRACTION_SMALLEST} in size`;
}

function numberScalar(phrase: string): OperatorRule {
  return ({ label, value, ...column }) => words(numberFits(value, column) ? `${label} ${phrase} ${String(value)}` : null, numberExpects(column));
}

/** `BETWEEN` reads both ends inclusively and matches nothing when the first end is the larger. */
const numberRange: OperatorRule = ({ label, value, ...column }) => {
  const range = exactRecord(value, OPERATOR_OBJECT_VALUE_KEYS.between!);
  const ok = range && numberFits(range.from, column) && numberFits(range.to, column) && range.from <= range.to;
  return words(ok ? `${label} is between ${String(range.from)} and ${String(range.to)} (inclusive)` : null,
    `{ from, to }, from no larger than to; each ${numberExpects(column)}`);
};

const NUMBER_RULES: Record<string, OperatorRule> = {
  equals: numberScalar('is'),
  notEquals: negative(numberScalar('is not')),
  greaterThan: numberScalar('is greater than'),
  greaterThanOrEquals: numberScalar('is at least'),
  lessThan: numberScalar('is less than'),
  lessThanOrEquals: numberScalar('is at most'),
  between: numberRange,
  isNull,
  isNotNull,
};

function booleanScalar(phrase: string): OperatorRule {
  return ({ label, value }) => words(typeof value === 'boolean' ? `${label} ${phrase} ${String(value)}` : null, 'true or false');
}

const BOOLEAN_RULES: Record<string, OperatorRule> = {
  equals: booleanScalar('is'),
  notEquals: negative(booleanScalar('is not')),
  isNull,
  isNotNull,
};

/**
 * A device state the engine reads as yes or no: false, "no" and "false" are
 * no, and any other value is yes; `notEquals` turns it around. Only these
 * six values are accepted, and the words give the state that is matched.
 */
const POLARITY_YES = new Set<unknown>([true, 'yes', 'true']);
const POLARITY_NO = new Set<unknown>([false, 'no', 'false']);

function polarity(negate: boolean): OperatorRule {
  return ({ label, value }) => {
    if (!POLARITY_YES.has(value) && !POLARITY_NO.has(value)) return { expects: 'true or false' };
    return { text: `${label} is ${POLARITY_YES.has(value) !== negate}` };
  };
}

const POLARITY_RULES: Record<string, OperatorRule> = {
  equals: polarity(false),
  notEquals: polarity(true),
};

const DATE_EXPECTS = 'a date (2026-01-31) or a UTC date and time (2026-01-31T09:30:00Z)';

function dateScalar(phrase: string): OperatorRule {
  return ({ label, value }) => words(typeof value === 'string' && isRuleDateText(value) ? `${label} ${phrase} ${dateText(value)}` : null, DATE_EXPECTS);
}

const dateRange: OperatorRule = ({ label, value }) => {
  const range = exactRecord(value, OPERATOR_OBJECT_VALUE_KEYS.between!);
  const from = typeof range?.from === 'string' ? ruleDateInstant(range.from) : null;
  const to = typeof range?.to === 'string' ? ruleDateInstant(range.to) : null;
  const ok = from !== null && to !== null && from <= to;
  return words(ok ? `${label} is between ${dateText(range!.from as string)} and ${dateText(range!.to as string)} (inclusive)` : null,
    `{ from, to } with two dates, from no later than to; each ${DATE_EXPECTS}`);
};

/**
 * Largest "within the last" amount. The engine subtracts amount x unit from
 * NOW(), and Postgres timestamps reach back only to 4713 BC: 50000 months
 * (about 4167 years) before now stays inside that range, and every smaller
 * unit stays further inside it.
 */
export const MAX_RELATIVE_AMOUNT = 50000;

function relative(phrase: string): OperatorRule {
  return ({ label, value }) => {
    const span = exactRecord(value, OPERATOR_OBJECT_VALUE_KEYS.withinLast!);
    const amount = span?.amount;
    const unit = span?.unit;
    if (!Number.isSafeInteger(amount) || (amount as number) < 1 || (amount as number) > MAX_RELATIVE_AMOUNT
      || !RELATIVE_UNITS.includes(unit as never)) {
      return {
        expects: `{ amount, unit } with a whole amount from 1 to ${MAX_RELATIVE_AMOUNT} and a unit of ${RELATIVE_UNITS.join(', ')}`,
      };
    }
    const unitWord = amount === 1 ? (unit as string).slice(0, -1) : (unit as string);
    return { text: `${label} ${phrase} ${String(amount)} ${unitWord}` };
  };
}

const DATETIME_RULES: Record<string, OperatorRule> = {
  equals: dateScalar('is'),
  notEquals: negative(dateScalar('is not')),
  before: dateScalar('is before'),
  after: dateScalar('is after'),
  between: dateRange,
  withinLast: relative('is within the last'),
  notWithinLast: negative(relative('is not within the last')),
  isNull,
  isNotNull,
};

/**
 * `contains` on tags matches when at least one tag contains the text, in any
 * letter case, wildcards taken literally (`tagsContainsSQL`). Only one
 * non-blank text is accepted, as the other text rules accept one text: a list
 * (even of one item), blank text and non-text are refused.
 */
const tagsContains: OperatorRule = ({ value }) =>
  words(nonEmptyText(value) && value.trim() !== '' ? `At least one tag contains ${quoted(value)} ${ANY_CASE}` : null, 'a non-blank text');

const TAGS_RULES: Record<string, OperatorRule> = {
  contains: tagsContains,
  hasAny: textList('has any of'),
  hasAll: textList('has all of'),
  isEmpty: valueless('is empty'),
  isNotEmpty: valueless('is not empty'),
};

/** On the workload runtime list, `contains` is an exact item, not a text match. */
const WORKLOAD_RUNTIMES_RULES: Record<string, OperatorRule> = {
  contains: textScalar('includes'),
  hasAny: textList('has any of'),
  hasAll: textList('has all of'),
  isEmpty: valueless('is empty'),
  isNotEmpty: valueless('is not empty'),
};

function softwareText(text: (value: string) => string): OperatorRule {
  return ({ value }) => words(nonEmptyText(value) ? text(quoted(value)) : null, 'a non-empty text');
}

function softwareList(text: (list: string) => string): OperatorRule {
  return ({ value }) => {
    const list = listText(value, nonEmptyText);
    return words(list === null ? null : text(list), 'a list of one or more non-empty texts');
  };
}

const SOFTWARE_INSTALLED_RULES: Record<string, OperatorRule> = {
  contains: softwareText((name) => `Has installed software whose name contains ${name} ${ANY_CASE}`),
  notContains: softwareText((name) => `Has no installed software whose name contains ${name} ${ANY_CASE}`),
  equals: softwareText((name) => `Has installed software named exactly ${name}`),
  in: softwareList((names) => `Has installed software named exactly one of ${names}`),
  hasAny: softwareList((names) => `Has installed software named exactly one of ${names}`),
  hasAll: softwareList((names) => `Has installed software named exactly each of ${names}`),
};

const SOFTWARE_NOT_INSTALLED_RULES: Record<string, OperatorRule> = {
  contains: softwareText((name) => `Has no installed software whose name contains ${name} ${ANY_CASE}`),
  equals: softwareText((name) => `Has no installed software named exactly ${name}`),
  in: softwareList((names) => `Has no installed software named exactly any of ${names}`),
  hasAny: softwareList((names) => `Has no installed software named exactly any of ${names}`),
};

const SOFTWARE_VENDOR_RULES: Record<string, OperatorRule> = {
  contains: softwareText((vendor) => `Has installed software whose vendor contains ${vendor} ${ANY_CASE}`),
  equals: softwareText((vendor) => `Has installed software whose vendor is ${vendor} ${ANY_CASE}`),
};

/** The engine trims the name and version, matches the name in any letter case and drops a leading `v`. */
function softwareVersion(phrase: string): OperatorRule {
  return ({ value }) => {
    const record = exactRecord(value, SOFTWARE_VERSION_VALUE_KEYS);
    const name = record?.name;
    const version = typeof record?.version === 'string' && record.version.length <= MAX_SOFTWARE_VERSION
      ? FULLY_COMPARED_SOFTWARE_VERSION.exec(record.version)?.[1] ?? null
      : null;
    if (!nonEmptyText(name) || name.length > MAX_SOFTWARE_NAME || name !== name.trim() || version === null) {
      return { expects: '{ name, version } with a software name and a version of numbers separated by dots, such as 23.1 or v10.0.5' };
    }
    return { text: `Has installed software named ${quoted(name)} ${ANY_CASE} ${phrase} ${version} (compared number by number)` };
  };
}

const SOFTWARE_VERSION_RULES: Record<string, OperatorRule> = {
  below: softwareVersion('with a version below'),
  atLeast: softwareVersion('with a version of at least'),
  equals: softwareVersion('with version'),
};

const RULES_BY_KIND: Readonly<Record<RuleFieldKind, Readonly<Record<string, OperatorRule>>>> = {
  text: TEXT_RULES,
  networkText: NETWORK_TEXT_RULES,
  id: ID_RULES,
  groupId: GROUP_ID_RULES,
  enum: ENUM_RULES,
  number: NUMBER_RULES,
  dayCount: NUMBER_RULES,
  boolean: BOOLEAN_RULES,
  polarity: POLARITY_RULES,
  datetime: DATETIME_RULES,
  tags: TAGS_RULES,
  workloadRuntimes: WORKLOAD_RUNTIMES_RULES,
  softwareInstalled: SOFTWARE_INSTALLED_RULES,
  softwareNotInstalled: SOFTWARE_NOT_INSTALLED_RULES,
  softwareVendor: SOFTWARE_VENDOR_RULES,
  softwareVersion: SOFTWARE_VERSION_RULES,
};

function fieldLabel(field: string, definition: FilterFieldDefinition, kind: RuleFieldKind): string {
  const label = field.startsWith('custom.') ? `custom field ${quoted(field.slice('custom.'.length))}` : definition.label;
  // The engine counts days from the seconds elapsed, so a day count has a fraction.
  return kind === 'dayCount' ? `${label} (counted with fractions)` : label;
}

export type ConditionReading = { ok: true; text: string } | { ok: false; problem: string };

/**
 * A condition read as the engine reads it: the words for it, or why it is
 * outside the allowlist. `hasValue` is false when the condition has no value.
 */
export function readCondition(field: string, operator: string, value: unknown, hasValue: boolean): ConditionReading {
  const named = `field ${quoted(field)} with operator ${quoted(operator)}`;
  const kind = ruleFieldKind(field);
  const definition = getFieldDefinition(field);
  const fact = kind && definition ? deviceFactField(field) : undefined;
  // A rule takes a fact's group operators, which can be fewer than a list's.
  const operators: readonly string[] | undefined = fact?.groupOperators ?? definition?.operators;
  const rule = kind && operators?.includes(operator) ? RULES_BY_KIND[kind][operator] : undefined;
  if (!rule || !definition || !kind) return { ok: false, problem: `${named} takes no value the assistant can send` };
  const noValue = field.startsWith('custom.') ? 'value' : NO_VALUE[field];
  const reading = rule({
    label: fieldLabel(field, definition, kind),
    definition,
    value,
    hasValue: hasValue && value !== undefined,
    negativeNote: fact ? factNegativeNote(fact) : noValue === 'hardware' ? HARDWARE_NEGATIVE_NOTE : noValue === 'value' ? NEGATIVE_NOTE : '',
    isNullNote: fact ? FACT_NOTE : noValue === 'hardware' ? HARDWARE_IS_NULL_NOTE : '',
    integer: INTEGER_FIELDS.has(field) || fact?.type === 'number',
    fact: fact !== undefined,
  });
  return 'text' in reading ? { ok: true, text: reading.text } : { ok: false, problem: `${named} takes ${reading.expects}` };
}
