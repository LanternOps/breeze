import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_KEYS, deviceFactField } from '@breeze/shared';
import type { FilterFieldDefinition } from '@breeze/shared/types/filters';
import { softwareVersionValueSchema } from '@breeze/shared/validators';

vi.mock('./deviceFacts/ready', async () => ({ readyDeviceFactField: (await import('@breeze/shared')).deviceFactField }));

import { describeGroupRule } from './deviceGroupRuleText';
import { OPERATOR_OBJECT_VALUE_KEYS, quoted, SOFTWARE_VERSION_VALUE_KEYS } from './deviceGroupRuleValues';
import { deviceHardware, deviceMetrics, devices } from '../db/schema';
import { FILTER_FIELDS, getFieldDefinition } from './filterFieldCatalog';
import { validateToolInput } from './aiToolSchemas';

/*
 * The values the assistant may put in a device group rule are an allowlist:
 * for every field in the filter catalog and every operator the catalog offers
 * for it, the value shapes the filter engine reads as written, and the text
 * the approver is shown for each. Every other value is refused, both by the
 * rule text (`renderable` is false) and by the tool's input schema.
 */

const one = (field: string, operator: string, value?: unknown) => ({
  operator: 'AND' as const,
  conditions: [value === undefined ? { field, operator } : { field, operator, value }],
});

function engineSource(): string {
  return readFileSync(join(__dirname, 'filterEngine.ts'), 'utf8');
}

/** The source of a top-level function of the filter engine. */
function engineFunction(name: string): string {
  const source = engineSource();
  const start = source.search(new RegExp(`\\nexport function ${name}\\(|\\nfunction ${name}\\(`));
  expect(start, name).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('\n}\n', start));
}

/** The source of the filter engine's `applyOperator`, split by `case '<operator>':`. */
function engineCases(): Map<string, string> {
  const parts = engineFunction('applyOperator').split(/\n\s*case '/);
  const cases = new Map<string, string>();
  for (const part of parts.slice(1)) cases.set(part.slice(0, part.indexOf("'")), part);
  return cases;
}

const UUID = '0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e6f';

type Kind =
  | 'text' | 'networkText' | 'id' | 'groupId' | 'enum' | 'number' | 'dayCount' | 'boolean' | 'polarity' | 'datetime'
  | 'tags' | 'workloadRuntimes' | 'softwareInstalled' | 'softwareNotInstalled' | 'softwareVendor' | 'softwareVersion';

/** How the engine compares each catalog field, read from `buildConditionSQL` and `getColumnForField`. */
const KIND_OF_FIELD: Record<string, Kind> = {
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

/** A custom field is compared as text, whatever type its definition declares. */
const CUSTOM_FIELD = 'custom.owner';

/** The value shapes every cell is tried with. `sample` is a value of the field's own kind. */
function shapes(kind: Kind, definition: FilterFieldDefinition): Record<string, unknown> {
  const sample = sampleValue(kind, definition);
  return {
    missing: undefined,
    null: null,
    emptyString: '',
    zero: 0,
    false: false,
    true: true,
    string: 'gamma-3',
    number: 7,
    emptyArray: [],
    oneItemArray: ['gamma-3'],
    sample,
    sampleList: [sample],
    object: { a: 1 },
    ...KIND_EXTRA_SHAPES[kind],
  };
}

function sampleValue(kind: Kind, definition: FilterFieldDefinition): unknown {
  switch (kind) {
    case 'id': case 'groupId': return UUID;
    case 'enum': return definition.enumValues![0];
    case 'number': case 'dayCount': return 7;
    case 'boolean': case 'polarity': return true;
    case 'datetime': return '2026-01-01';
    case 'workloadRuntimes': return 'docker';
    case 'softwareVersion': return { name: '7-Zip', version: '23.1' };
    default: return 'gamma-3';
  }
}

const KIND_EXTRA_SHAPES: Partial<Record<Kind, Record<string, unknown>>> = {
  text: { twoItems: ['gamma-3', 'delta-4'], arrayWithEmpty: ['gamma-3', ''], numberList: [1, 2], range: { from: 1, to: 2 } },
  networkText: { twoItems: ['gamma-3', 'delta-4'], arrayWithEmpty: ['gamma-3', ''], numberList: [1, 2] },
  id: { notUuid: 'web-servers', uuidListWithName: [UUID, 'web-servers'] },
  groupId: { notUuid: 'web-servers', uuidListWithName: [UUID, 'web-servers'] },
  enum: { wrongCase: 'WINDOWS-X', numberList: [1] },
  number: {
    negativeWhole: -3, fraction: 2.5, negativeFraction: -2.5, integerMax: 2147483647, overIntegerMax: 2147483648,
    huge: 9007199254740994, tiny: 1e-20, numericText: '7',
    range: { from: 1, to: 2 }, sameEnds: { from: 3, to: 3 }, fractionRange: { from: 0.5, to: 99.5 }, overIntegerRange: { from: 0, to: 2147483648 },
    reversedRange: { from: 2, to: 1 }, dateRange: { from: '2026-01-01', to: '2026-02-01' }, rangeExtraKey: { from: 1, to: 2, unit: 'days' },
  },
  dayCount: {
    range: { from: 1, to: 2 }, reversedRange: { from: 2, to: 1 }, numericText: '7', fraction: 2.5, fractionRange: { from: 0.5, to: 99.5 },
    huge: 9007199254740994, tiny: 1e-20,
  },
  boolean: { yes: 'yes', no: 'no', trueText: 'true', one: 1 },
  polarity: { yes: 'yes', no: 'no', trueText: 'true', falseText: 'false', capitalYes: 'Yes', one: 1 },
  datetime: {
    dateTime: '2026-01-01T12:00:00Z',
    dateTimeFraction: '2026-01-01T12:00:00.123456Z',
    dateTimeOffset: '2026-01-01T12:00:00+02:00',
    dateTimeNoZone: '2026-01-01T12:00:00',
    word: 'now',
    notADay: '2026-02-30',
    dateRange: { from: '2026-01-01', to: '2026-02-01T12:00:00Z' },
    reversedDateRange: { from: '2026-02-01', to: '2026-01-01' },
    offsetRange: { from: '2026-01-01T00:00:00+05:00', to: '2026-02-01' },
    numberRange: { from: 1, to: 2 },
    relative: { amount: 3, unit: 'days' },
    relativeOne: { amount: 1, unit: 'weeks' },
    relativeFraction: { amount: 1.5, unit: 'hours' },
    relativeLargest: { amount: 50000, unit: 'months' },
    relativeTooLarge: { amount: 50001, unit: 'months' },
    relativeTooLargeMinutes: { amount: 50001, unit: 'minutes' },
    relativeZero: { amount: 0, unit: 'days' },
    relativeUnknownUnit: { amount: 3, unit: 'years' },
    relativeExtraKey: { amount: 3, unit: 'days', from: 1 },
  },
  tags: { twoItems: ['gamma-3', 'delta-4'], arrayWithEmpty: ['gamma-3', ''], numberList: [1], blank: ' \t ', percent: '50%_off' },
  workloadRuntimes: { twoItems: ['docker', 'podman'], arrayWithEmpty: ['docker', ''] },
  softwareInstalled: { twoItems: ['gamma-3', 'delta-4'], arrayWithEmpty: ['gamma-3', ''], numberList: [1] },
  softwareNotInstalled: { twoItems: ['gamma-3', 'delta-4'], arrayWithEmpty: ['gamma-3', ''], numberList: [1] },
  softwareVersion: {
    vVersion: { name: '7-Zip', version: 'v23.1' },
    longVersion: { name: '7-Zip', version: '1.2.3.4' },
    suffixVersion: { name: '7-Zip', version: '23.1-rc1' },
    wordVersion: { name: '7-Zip', version: 'latest' },
    spacedName: { name: ' 7-Zip ', version: '23.1' },
    spacedVersion: { name: '7-Zip', version: ' 23.1' },
    emptyName: { name: '', version: '23.1' },
    numberVersion: { name: '7-Zip', version: 23.1 },
    nameOnly: { name: '7-Zip' },
    extraKey: { name: '7-Zip', version: '23.1', from: 1 },
  },
};

const ANY_CASE = '(any letter case)';

const NEGATIVE_NOTE = ' (a device with no value for this field does not match)';
const HARDWARE_NEGATIVE_NOTE = ' (a device with no value for this field, or with no hardware report, does not match)';
const HARDWARE_IS_NULL_NOTE = ' (a device with no hardware report does not match)';

/** The branch of the filter engine that compares a field, read from its source. */
type EngineBranch =
  | { by: 'ownCode'; name: string }
  | { by: 'computed'; name: string }
  | { by: 'table'; table: string; column: string };

/** `getColumnForField`'s rules, in order: an exact field or a prefix, the table, and whether it computes the value. */
function columnRules(): Array<{ exact?: string; prefix?: string; table: string; computed: boolean }> {
  return engineFunction('getColumnForField').split(/\n {2}if \(/).slice(1).map((chunk) => ({
    exact: /^field === '([^']+)'/.exec(chunk)?.[1],
    prefix: /^field\.startsWith\('([^']+)'\)/.exec(chunk)?.[1],
    table: /table: '(\w+)'/.exec(chunk)?.[1] ?? '',
    computed: /\bcomputed:/.test(chunk),
  }));
}

function ownCodeFields(): Set<string> {
  return new Set([...engineFunction('buildConditionSQL').matchAll(/field === '([^']+)'/g)].map((match) => match[1]!));
}

function engineBranch(field: string): EngineBranch {
  if (ownCodeFields().has(field)) return { by: 'ownCode', name: field };
  const rule = columnRules().find((candidate) => candidate.exact === field || (candidate.prefix && field.startsWith(candidate.prefix)));
  if (rule?.computed) return { by: 'computed', name: rule.prefix ?? field };
  const table = rule?.table ?? 'devices';
  return { by: 'table', table, column: rule?.prefix ? field.slice(rule.prefix.length) : field };
}

/** The source of `buildConditionSQL`'s branch for a table. */
function tableBranchSource(table: string): string {
  const body = engineFunction('buildConditionSQL');
  const start = body.indexOf(`if (fieldInfo.table === '${table}') {`);
  expect(start, table).toBeGreaterThan(-1);
  return body.slice(start, body.indexOf('\n  }\n', start));
}

/*
 * Whether a branch compares one value per device or a condition over many rows
 * of a related table. A table branch that runs EXISTS reads a related table;
 * each such table, and each field with code of its own, is classified here.
 */
const RELATED_TABLE_ROWS: Record<string, 'one' | 'many'> = {
  hardware: 'one', // device_hardware: device_id is the key
  network: 'many', // device_network: a row per interface
  software: 'many', // software_inventory: a row per installed item
  groups: 'many', // device_group_memberships: a row per group
};
/** `ownRowList`: a list column on the device's own row (one row per device, several values in it). */
type Rows = 'one' | 'many' | 'deviceState' | 'ownRowList';
const OWN_CODE_ROWS: Record<string, Rows> = {
  'patches.pending': 'deviceState',
  'alerts.critical': 'deviceState',
  'system.rebootRequired': 'deviceState',
  'networkIsolation.active': 'deviceState',
  hasBrokenInstall: 'deviceState',
  logShippingFailing: 'deviceState',
  'software.installed': 'many',
  'software.version': 'many',
  'software.vendor': 'many',
  tags: 'ownRowList',
  workloadRuntimes: 'ownRowList',
};
/** The kinds whose words say what runs over many rows ("any ...", "has installed software ...", membership). */
const MANY_ROW_KINDS = new Set<Kind>(['networkText', 'groupId', 'softwareInstalled', 'softwareNotInstalled', 'softwareVendor', 'softwareVersion']);

function rowsOf(field: string): Rows {
  const branch = engineBranch(field);
  if (branch.by === 'ownCode') {
    expect(OWN_CODE_ROWS, `classify ${field}: one value per device, a list on the device's own row, or many rows`).toHaveProperty([field]);
    const rows = OWN_CODE_ROWS[field]!;
    if (rows === 'ownRowList') {
      // Read from the schema: an array column of the devices table itself.
      const column = devices[field as keyof typeof devices] as { columnType?: string } | undefined;
      expect(column?.columnType, `${field} is classified as a list on the device's own row`).toBe('PgArray');
    }
    return rows;
  }
  if (branch.by === 'computed') return 'one';
  if (branch.table === 'software') return 'many';
  if (!/EXISTS/.test(tableBranchSource(branch.table))) return 'one';
  expect(RELATED_TABLE_ROWS, `classify table ${branch.table}: one row per device, or many`).toHaveProperty([branch.table]);
  return RELATED_TABLE_ROWS[branch.table]!;
}

/*
 * Whether a device can have no value for a field, read from the schema, and
 * whether the column holds whole numbers. A computed field is classified by
 * hand, from its SQL in getColumnForField.
 */
const COMPUTED_NO_VALUE: Record<string, 'none' | 'value'> = {
  'hardware.health': 'value', // no health report: NULL
  'warranty.status': 'none', // COALESCE(..., 'unknown')
  'custom.': 'value', // no value row: NULL
  architecture: devices.architecture.notNull ? 'none' : 'value',
  daysSinceLastSeen: devices.lastSeenAt.notNull ? 'none' : 'value',
  daysSinceEnrolled: devices.enrolledAt.notNull ? 'none' : 'value',
};

function fieldFacts(field: string): { noValue: 'none' | 'value' | 'hardware'; integer: boolean } {
  const branch = engineBranch(field);
  const integerColumn = (column: unknown) => (column as { columnType?: string } | undefined)?.columnType === 'PgInteger';
  if (branch.by === 'computed') {
    expect(COMPUTED_NO_VALUE, `classify computed field ${branch.name}`).toHaveProperty([branch.name]);
    return { noValue: COMPUTED_NO_VALUE[branch.name]!, integer: false };
  }
  if (branch.by === 'table' && branch.table === 'devices') {
    const column = devices[branch.column as keyof typeof devices] as { notNull?: boolean } | undefined;
    return { noValue: column?.notNull ? 'none' : 'value', integer: integerColumn(column) };
  }
  if (branch.by === 'table' && branch.table === 'hardware') {
    return { noValue: 'hardware', integer: integerColumn(deviceHardware[branch.column as keyof typeof deviceHardware]) };
  }
  if (branch.by === 'table' && branch.table === 'metrics') {
    // The latest sample's value; a device with no sample has none.
    return { noValue: 'value', integer: integerColumn(deviceMetrics[branch.column as keyof typeof deviceMetrics]) };
  }
  return { noValue: 'none', integer: false };
}

/** The accepted cells for each kind and operator: shape name to the exact text. Every other cell is refused. */
function accepted(kind: Kind, operator: string, label: string, definition: FilterFieldDefinition, field: string): Record<string, string> {
  const enumValue = definition.enumValues?.[0];
  const facts = fieldFacts(field);
  // Said after a negative operator's words when a device can have no value for the field.
  const not = facts.noValue === 'none' ? '' : facts.noValue === 'hardware' ? HARDWARE_NEGATIVE_NOTE : NEGATIVE_NOTE;
  const unset = facts.noValue === 'hardware' ? HARDWARE_IS_NULL_NOTE : '';
  switch (kind) {
    case 'text': return ({
      equals: { string: `${label} is "gamma-3"`, sample: `${label} is "gamma-3"` },
      notEquals: { string: `${label} is not "gamma-3"${not}`, sample: `${label} is not "gamma-3"${not}` },
      contains: { string: `${label} contains "gamma-3" ${ANY_CASE}`, sample: `${label} contains "gamma-3" ${ANY_CASE}` },
      notContains: { string: `${label} does not contain "gamma-3" ${ANY_CASE}${not}`, sample: `${label} does not contain "gamma-3" ${ANY_CASE}${not}` },
      startsWith: { string: `${label} starts with "gamma-3" ${ANY_CASE}`, sample: `${label} starts with "gamma-3" ${ANY_CASE}` },
      endsWith: { string: `${label} ends with "gamma-3" ${ANY_CASE}`, sample: `${label} ends with "gamma-3" ${ANY_CASE}` },
      matches: { string: `${label} matches the regular expression "gamma-3"`, sample: `${label} matches the regular expression "gamma-3"` },
      in: {
        oneItemArray: `${label} is one of ["gamma-3"]`, sampleList: `${label} is one of ["gamma-3"]`,
        twoItems: `${label} is one of ["gamma-3", "delta-4"]`,
      },
      notIn: {
        oneItemArray: `${label} is not one of ["gamma-3"]${not}`, sampleList: `${label} is not one of ["gamma-3"]${not}`,
        twoItems: `${label} is not one of ["gamma-3", "delta-4"]${not}`,
      },
      isNull: { missing: `${label} is not set${unset}` },
      isNotNull: { missing: `${label} is set` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'networkText': {
      // Evaluated over every interface row of the device: what runs is "any interface's ...".
      const any = `Any network interface's ${label}`;
      return ({
        equals: { string: `${any} is "gamma-3"`, sample: `${any} is "gamma-3"` },
        contains: { string: `${any} contains "gamma-3" ${ANY_CASE}`, sample: `${any} contains "gamma-3" ${ANY_CASE}` },
        startsWith: { string: `${any} starts with "gamma-3" ${ANY_CASE}`, sample: `${any} starts with "gamma-3" ${ANY_CASE}` },
        endsWith: { string: `${any} ends with "gamma-3" ${ANY_CASE}`, sample: `${any} ends with "gamma-3" ${ANY_CASE}` },
        matches: { string: `${any} matches the regular expression "gamma-3"`, sample: `${any} matches the regular expression "gamma-3"` },
        in: {
          oneItemArray: `${any} is one of ["gamma-3"]`, sampleList: `${any} is one of ["gamma-3"]`,
          twoItems: `${any} is one of ["gamma-3", "delta-4"]`,
        },
        isNotNull: { missing: `${any} is set` },
        // notEquals, notContains, notIn and isNull: refused, as no wording says what runs.
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
    case 'id': return ({
      equals: { sample: `${label} is "${UUID}"` },
      in: { sampleList: `${label} is one of ["${UUID}"]` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'groupId': return ({
      // A device is in any number of groups: membership, and its true negation (NOT EXISTS).
      equals: { sample: `Is a member of the device group "${UUID}"` },
      notEquals: { sample: `Is not a member of the device group "${UUID}"` },
      in: { sampleList: `Is a member of one of the device groups ["${UUID}"]` },
      notIn: { sampleList: `Is a member of none of the device groups ["${UUID}"]` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'enum': return ({
      equals: { sample: `${label} is "${enumValue}"` },
      notEquals: { sample: `${label} is not "${enumValue}"${not}` },
      in: { sampleList: `${label} is one of ["${enumValue}"]` },
      notIn: { sampleList: `${label} is not one of ["${enumValue}"]${not}` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'number':
    case 'dayCount': {
      const shown = kind === 'dayCount' ? `${label} (counted with fractions)` : label;
      const scalar = (words: string, after = '') => ({
        zero: `${shown} ${words} 0${after}`, number: `${shown} ${words} 7${after}`, sample: `${shown} ${words} 7${after}`,
        ...(kind === 'number' ? { negativeWhole: `${shown} ${words} -3${after}`, integerMax: `${shown} ${words} 2147483647${after}` } : {}),
        ...(facts.integer ? {} : { fraction: `${shown} ${words} 2.5${after}` }),
        ...(facts.integer || kind === 'dayCount' ? {} : {
          negativeFraction: `${shown} ${words} -2.5${after}`, overIntegerMax: `${shown} ${words} 2147483648${after}`,
        }),
      });
      return ({
        equals: scalar('is'),
        notEquals: scalar('is not', not),
        greaterThan: scalar('is greater than'),
        greaterThanOrEquals: scalar('is at least'),
        lessThan: scalar('is less than'),
        lessThanOrEquals: scalar('is at most'),
        between: {
          range: `${shown} is between 1 and 2 (inclusive)`,
          ...(kind === 'number' ? { sameEnds: `${shown} is between 3 and 3 (inclusive)` } : {}),
          ...(facts.integer ? {} : { fractionRange: `${shown} is between 0.5 and 99.5 (inclusive)` }),
          ...(facts.integer || kind === 'dayCount' ? {} : { overIntegerRange: `${shown} is between 0 and 2147483648 (inclusive)` }),
        },
        isNull: { missing: `${shown} is not set${unset}` },
        isNotNull: { missing: `${shown} is set` },
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
    case 'boolean': return ({
      equals: { true: `${label} is true`, sample: `${label} is true`, false: `${label} is false` },
      notEquals: { true: `${label} is not true${not}`, sample: `${label} is not true${not}`, false: `${label} is not false${not}` },
      isNull: { missing: `${label} is not set` },
      isNotNull: { missing: `${label} is set` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'polarity': {
      const yes = `${label} is true`;
      const no = `${label} is false`;
      if (operator === 'equals') return { true: yes, sample: yes, yes, trueText: yes, false: no, no, falseText: no };
      if (operator === 'notEquals') return { true: no, sample: no, yes: no, trueText: no, false: yes, no: yes, falseText: yes };
      return {};
    }
    case 'datetime': {
      const day = '"2026-01-01" (00:00 UTC)';
      const scalar = (words: string, after = '') => ({
        sample: `${label} ${words} ${day}${after}`,
        dateTime: `${label} ${words} "2026-01-01T12:00:00Z"${after}`,
        dateTimeFraction: `${label} ${words} "2026-01-01T12:00:00.123456Z"${after}`,
      });
      return ({
        equals: scalar('is'),
        notEquals: scalar('is not', not),
        before: scalar('is before'),
        after: scalar('is after'),
        between: { dateRange: `${label} is between ${day} and "2026-02-01T12:00:00Z" (inclusive)` },
        withinLast: {
          relative: `${label} is within the last 3 days`,
          relativeOne: `${label} is within the last 1 week`,
          relativeLargest: `${label} is within the last 50000 months`,
        },
        notWithinLast: {
          relative: `${label} is not within the last 3 days${not}`,
          relativeOne: `${label} is not within the last 1 week${not}`,
          relativeLargest: `${label} is not within the last 50000 months${not}`,
        },
        isNull: { missing: `${label} is not set` },
        isNotNull: { missing: `${label} is set` },
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
    case 'tags': return ({
      hasAny: {
        oneItemArray: `${label} has any of ["gamma-3"]`, sampleList: `${label} has any of ["gamma-3"]`,
        twoItems: `${label} has any of ["gamma-3", "delta-4"]`,
      },
      hasAll: {
        oneItemArray: `${label} has all of ["gamma-3"]`, sampleList: `${label} has all of ["gamma-3"]`,
        twoItems: `${label} has all of ["gamma-3", "delta-4"]`,
      },
      isEmpty: { missing: `${label} is empty` },
      isNotEmpty: { missing: `${label} is not empty` },
      // One non-blank text only: a one-item list, several values, blank text and non-text are refused.
      contains: {
        string: `At least one tag contains "gamma-3" ${ANY_CASE}`, sample: `At least one tag contains "gamma-3" ${ANY_CASE}`,
        percent: `At least one tag contains "50%_off" ${ANY_CASE}`,
      },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'workloadRuntimes': return ({
      contains: { string: `${label} includes "gamma-3"`, sample: `${label} includes "docker"` },
      hasAny: {
        oneItemArray: `${label} has any of ["gamma-3"]`, sampleList: `${label} has any of ["docker"]`,
        twoItems: `${label} has any of ["docker", "podman"]`,
      },
      hasAll: {
        oneItemArray: `${label} has all of ["gamma-3"]`, sampleList: `${label} has all of ["docker"]`,
        twoItems: `${label} has all of ["docker", "podman"]`,
      },
      isEmpty: { missing: `${label} is empty` },
      isNotEmpty: { missing: `${label} is not empty` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'softwareInstalled': {
      const list = (words: string) => ({
        oneItemArray: `${words} ["gamma-3"]`, sampleList: `${words} ["gamma-3"]`, twoItems: `${words} ["gamma-3", "delta-4"]`,
      });
      return ({
        contains: {
          string: `Has installed software whose name contains "gamma-3" ${ANY_CASE}`,
          sample: `Has installed software whose name contains "gamma-3" ${ANY_CASE}`,
        },
        notContains: {
          string: `Has no installed software whose name contains "gamma-3" ${ANY_CASE}`,
          sample: `Has no installed software whose name contains "gamma-3" ${ANY_CASE}`,
        },
        equals: { string: 'Has installed software named exactly "gamma-3"', sample: 'Has installed software named exactly "gamma-3"' },
        in: list('Has installed software named exactly one of'),
        hasAny: list('Has installed software named exactly one of'),
        hasAll: list('Has installed software named exactly each of'),
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
    case 'softwareNotInstalled': {
      const list = (words: string) => ({
        oneItemArray: `${words} ["gamma-3"]`, sampleList: `${words} ["gamma-3"]`, twoItems: `${words} ["gamma-3", "delta-4"]`,
      });
      return ({
        contains: {
          string: `Has no installed software whose name contains "gamma-3" ${ANY_CASE}`,
          sample: `Has no installed software whose name contains "gamma-3" ${ANY_CASE}`,
        },
        equals: { string: 'Has no installed software named exactly "gamma-3"', sample: 'Has no installed software named exactly "gamma-3"' },
        in: list('Has no installed software named exactly any of'),
        hasAny: list('Has no installed software named exactly any of'),
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
    case 'softwareVendor': return ({
      contains: {
        string: `Has installed software whose vendor contains "gamma-3" ${ANY_CASE}`,
        sample: `Has installed software whose vendor contains "gamma-3" ${ANY_CASE}`,
      },
      equals: {
        string: `Has installed software whose vendor is "gamma-3" ${ANY_CASE}`,
        sample: `Has installed software whose vendor is "gamma-3" ${ANY_CASE}`,
      },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'softwareVersion': {
      const named = `Has installed software named "7-Zip" ${ANY_CASE}`;
      const versions = (words: string) => ({
        sample: `${named} ${words} 23.1 (compared number by number)`,
        vVersion: `${named} ${words} 23.1 (compared number by number)`,
        longVersion: `${named} ${words} 1.2.3.4 (compared number by number)`,
      });
      return ({
        below: versions('with a version below'),
        atLeast: versions('with a version of at least'),
        equals: versions('with version'),
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
  }
}

function catalogCells(): Array<{ field: string; definition: FilterFieldDefinition; kind: Kind | undefined }> {
  const custom = getFieldDefinition(CUSTOM_FIELD)!;
  return [
    ...FILTER_FIELDS.map((definition) => ({ field: definition.key, definition, kind: KIND_OF_FIELD[definition.key] })),
    { field: CUSTOM_FIELD, definition: custom, kind: 'text' as const },
  ];
}

function fieldLabel(field: string, definition: FilterFieldDefinition): string {
  return field.startsWith('custom.') ? `custom field "${field.slice('custom.'.length)}"` : definition.label;
}

function toolAccepts(field: string, operator: string, value: unknown): boolean {
  return validateToolInput('manage_groups', {
    action: 'create', name: 'Matrix', type: 'dynamic', filterConditions: one(field, operator, value),
  }).success;
}

describe('every field and operator in the catalog, with every value shape', () => {
  it('has an expectation for every catalog field', () => {
    const missing = FILTER_FIELDS.map((definition) => definition.key).filter((key) => !KIND_OF_FIELD[key]);
    expect(missing, 'add these fields to KIND_OF_FIELD and to the allowlist in deviceGroupRuleValues.ts').toEqual([]);
  });

  for (const { field, definition, kind } of catalogCells()) {
    for (const operator of definition.operators) {
      it(`${field} ${operator}`, () => {
        expect(kind, `${field} has no expectation`).toBeDefined();
        const expected = accepted(kind!, operator, fieldLabel(field, definition), definition, field);
        const cells = shapes(kind!, definition);
        for (const name of Object.keys(expected)) expect(cells, `${field} ${operator}: unknown shape ${name}`).toHaveProperty(name);
        const wrong: string[] = [];
        for (const [name, value] of Object.entries(cells)) {
          const rule = describeGroupRule(one(field, operator, value));
          const want = expected[name];
          const got = rule.renderable ? rule.text : 'refused';
          if (got !== (want ?? 'refused')) wrong.push(`${name}: expected ${want ?? 'refused'}, got ${got}`);
          if (toolAccepts(field, operator, value) !== (want !== undefined)) {
            wrong.push(`${name}: the tool input schema ${want === undefined ? 'accepts' : 'refuses'} it`);
          }
        }
        expect(wrong).toEqual([]);
      });
    }
  }
});

describe('device facts (#15690)', () => {
  const NO_REPORT = ' (a device that sent no report does not match)';
  const text = (field: string, operator: string, value?: unknown) => {
    const rule = describeGroupRule(one(field, operator, value));
    return rule.renderable ? rule.text : 'refused';
  };
  const VALUES: Record<string, Record<string, unknown>> = {
    boolean: { equals: true, notEquals: true },
    string: { equals: 'xts', notEquals: 'xts', in: ['xts'], notIn: ['xts'] },
    number: { equals: 3, notEquals: 3, greaterThan: 3, greaterThanOrEquals: 3, lessThan: 3, lessThanOrEquals: 3 },
    datetime: { withinLast: { amount: 7, unit: 'days' }, notWithinLast: { amount: 7, unit: 'days' } },
  };

  it('every fact and operator reads as words', () => {
    const table: string[] = [];
    for (const key of DEVICE_FACT_KEYS) {
      const field = deviceFactField(key)!;
      for (const operator of field.groupOperators ?? field.operators) {
        const value = field.type === 'enum' ? (operator === 'in' || operator === 'notIn' ? [field.values![0]] : field.values![0]) : VALUES[field.type]![operator];
        const words = text(key, operator, value);
        expect(words, `${key} ${operator}`).toContain(`${field.label} is `);
        expect(toolAccepts(key, operator, value), `${key} ${operator}`).toBe(true);
        const negative = ['notEquals', 'notIn', 'notWithinLast', 'isNull'].includes(operator);
        expect(words.includes('no report'), `${key} ${operator}: ${words}`).toBe(negative && !field.alwaysKnown);
        expect(words, `${key} ${operator}`).not.toContain('no value for this field');
        table.push(words);
      }
    }
    expect(table).toMatchSnapshot();
  });

  it('says who does not match a negative condition', () => {
    expect(text('securityStatus.firewallEnabled', 'notEquals', true)).toBe(`Firewall is not true${NO_REPORT}`);
    expect(text('securityStatus.firewallEnabled', 'isNull')).toBe(`Firewall is unknown${NO_REPORT}`);
    expect(text('securityStatus.firewallEnabled', 'isNotNull')).toBe('Firewall is known');
    expect(text('securityStatus.encryptionStatus', 'notIn', ['encrypted', 'partial'])).toBe(`Encryption is not one of ["encrypted", "partial"]${NO_REPORT}`);
    expect(text('onedrive.lastReportedAt', 'notWithinLast', { amount: 7, unit: 'days' })).toBe(`OneDrive last report is not within the last 7 days${NO_REPORT}`);
    expect(text('securityStatus.recoveryKeyEscrowed', 'notEquals', true)).toBe('Recovery key is not true');
    // "Is not 3" leaves out a device whose report has no count.
    expect(text('securityStatus.adminAccounts', 'notEquals', 3)).toBe('Admin accounts is not 3 (a device that sent no report, or a report without this value, does not match)');
    expect(text('securityStatus.threatsDetected', 'notEquals', 3)).toBe(`Threats is not 3${NO_REPORT}`);
  });

  it('refuses a value the fact cannot take, and an operator only a list offers', () => {
    for (const [field, operator, value] of [
      ['securityStatus.firewallEnabled', 'equals', 'yes'], ['securityStatus.encryptionStatus', 'equals', 'encripted'],
      ['securityStatus.threatsDetected', 'greaterThan', 1.5], ['securityStatus.threatsDetected', 'greaterThan', -1], ['onedrive.driftCount', 'equals', 2 ** 31],
      ['onedrive.lastReportedAt', 'before', '2026-12-01'], ['onedrive.lastReportedAt', 'isNull', undefined], ['securityStatus.status', 'equals', 'protected'],
    ] as const) {
      expect(text(field, operator, value), `${field} ${operator}`).toBe('refused');
      expect(toolAccepts(field, operator, value), `${field} ${operator}`).toBe(false);
    }
    expect(describeGroupRule(one('securityStatus.threatsDetected', 'greaterThan', -1)).problem).toContain('a whole number from 0 to 2147483647');
  });
});

describe('the rule text shows spaces as they are stored', () => {
  it('shows every space other than the ordinary space as an escape', () => {
    for (const [space, escape] of [[' ', '\\u00A0'], [' ', '\\u2003'], [' ', '\\u202F'], ['　', '\\u3000'], [' ', '\\u1680']]) {
      expect(quoted(`DC${space}01`)).toBe(`"DC${escape}01"`);
      expect(describeGroupRule(one('hostname', 'equals', `DC${space}01`)).text).toBe(`Hostname is "DC${escape}01"`);
      expect(describeGroupRule(one('tags', 'hasAny', [`DC${space}01`])).text).toBe(`Tags has any of ["DC${escape}01"]`);
    }
  });

  it('keeps an ordinary space, and its quotes show a leading or trailing one', () => {
    expect(describeGroupRule(one('hostname', 'equals', 'DC 01')).text).toBe('Hostname is "DC 01"');
    expect(describeGroupRule(one('hostname', 'equals', ' DC01 ')).text).toBe('Hostname is " DC01 "');
    expect(quoted(' DC01')).not.toBe(quoted('DC01'));
  });
});

describe('tags contains (#14329)', () => {
  const text = (value: unknown) => describeGroupRule(one('tags', 'contains', value));

  it('says what runs: at least one tag contains the text, in any letter case', () => {
    expect(text('POS')).toMatchObject({ renderable: true, text: `At least one tag contains "POS" ${ANY_CASE}` });
    expect(toolAccepts('tags', 'contains', 'POS')).toBe(true);
  });

  it('refuses blank text, several values, a one-item list and non-text values', () => {
    for (const value of ['', ' ', ' \t\n ', '\u00A0', ['pos'], ['pos', 'lab'], [], 7, true, null, { a: 1 }]) {
      expect(text(value).renderable, JSON.stringify(value)).toBe(false);
      expect(toolAccepts('tags', 'contains', value), JSON.stringify(value)).toBe(false);
    }
  });

  it('shows invisible characters in the text as escapes', () => {
    expect(text('pos\u200Bfront').text).toBe(`At least one tag contains "pos\\u200Bfront" ${ANY_CASE}`);
    expect(text('\u2003pos').text).toBe(`At least one tag contains "\\u2003pos" ${ANY_CASE}`);
    expect(text('a\u00A0b').text).toBe(`At least one tag contains "a\\u00A0b" ${ANY_CASE}`);
  });
});

describe('a field with no allowlist entry', () => {
  const added: FilterFieldDefinition = {
    key: 'hardware.tpmVersion', label: 'TPM Version', category: 'hardware', type: 'string',
    operators: ['equals', 'notEquals', 'contains', 'in', 'isNull'],
  };
  afterEach(() => {
    const index = FILTER_FIELDS.indexOf(added);
    if (index >= 0) FILTER_FIELDS.splice(index, 1);
  });

  it('is refused for every operator and value, even once it is in the catalog', () => {
    FILTER_FIELDS.push(added);
    const shown: string[] = [];
    for (const operator of added.operators) {
      for (const [name, value] of Object.entries(shapes('text', added))) {
        if (describeGroupRule(one(added.key, operator, value)).renderable) shown.push(`${operator} ${name}`);
        if (toolAccepts(added.key, operator, value)) shown.push(`${operator} ${name} (tool input schema)`);
      }
    }
    expect(shown).toEqual([]);
  });
});

describe('the allowlist follows the engine', () => {
  it('words every field the engine evaluates over many rows of a related table as what runs', () => {
    const wrong: string[] = [];
    for (const { field, kind } of catalogCells()) {
      const rows = rowsOf(field);
      if ((rows === 'many') !== MANY_ROW_KINDS.has(kind!)) wrong.push(`${field}: ${rows} rows, kind ${kind}`);
    }
    expect(wrong).toEqual([]);
    expect(catalogCells().filter(({ field }) => rowsOf(field) === 'many').map(({ field }) => field).sort()).toEqual([
      'groupId', 'network.ipAddress', 'network.macAddress', 'network.publicIp',
      'software.installed', 'software.notInstalled', 'software.vendor', 'software.version',
    ]);
  });

  it('classifies every computed field', () => {
    const computed = new Set(columnRules().filter((rule) => rule.computed).map((rule) => rule.prefix ?? rule.exact!));
    expect([...computed].sort()).toEqual(Object.keys(COMPUTED_NO_VALUE).sort());
  });

  it('treats as yes/no exactly the fields the engine reads with a yes/no polarity', () => {
    const body = engineFunction('buildConditionSQL');
    const polarity = new Set<string>();
    for (const branch of body.split(/\n {2}if \(/).slice(1)) {
      if (!/negative = value === false \|\| value === 'no' \|\| value === 'false'/.test(branch)) continue;
      const head = branch.slice(0, branch.indexOf('{'));
      for (const match of head.matchAll(/field === '([^']+)'/g)) polarity.add(match[1]!);
    }
    expect(polarity.size).toBeGreaterThan(0);
    const listed = Object.entries(KIND_OF_FIELD).filter(([, kind]) => kind === 'polarity').map(([key]) => key);
    expect([...polarity].sort()).toEqual(listed.sort());
  });

  it('gives a kind to every field the engine compares with its own code', () => {
    // A field named in buildConditionSQL or getColumnForField is compared in a
    // way of its own; a new one must be given a kind above and listed here.
    const ownCode = [
      'alerts.critical', 'architecture', 'daysSinceEnrolled', 'daysSinceLastSeen', 'groupId', 'hardware.health',
      'hasBrokenInstall', 'logShippingFailing', 'networkIsolation.active', 'patches.pending', 'software.installed', 'software.vendor',
      'software.version', 'system.rebootRequired', 'tags', 'warranty.status', 'workloadRuntimes',
    ];
    const named = new Set<string>();
    for (const name of ['buildConditionSQL', 'getColumnForField']) {
      for (const match of engineFunction(name).matchAll(/field === '([^']+)'/g)) named.add(match[1]!);
    }
    expect([...named].sort()).toEqual(ownCode);
  });

  it('reads an object value with the keys applyOperator reads, for every operator that reads one', () => {
    for (const [operator, block] of engineCases()) {
      // `length` is an array's, not a key of an object value.
      const read = [...new Set([...block.matchAll(/\bvalue\.(\w+)/g)].map((match) => match[1]!))].filter((key) => key !== 'length').sort();
      if (read.length === 0) {
        expect(OPERATOR_OBJECT_VALUE_KEYS[operator], operator).toBeUndefined();
      } else {
        expect([...(OPERATOR_OBJECT_VALUE_KEYS[operator] ?? [])].sort(), operator).toEqual(read);
      }
    }
  });

  it('reads a software version value with the keys of the shared software version value', () => {
    expect([...SOFTWARE_VERSION_VALUE_KEYS].sort()).toEqual(Object.keys(softwareVersionValueSchema.shape).sort());
    const block = engineFunction('buildConditionSQL');
    const start = block.indexOf("if (field === 'software.version') {");
    const operators = [...block.slice(start, block.indexOf("if (field === 'software.vendor')", start)).matchAll(/case '(\w+)':/g)]
      .map((match) => match[1]!).sort();
    expect([...getFieldDefinition('software.version')!.operators].sort()).toEqual(operators);
  });
});
