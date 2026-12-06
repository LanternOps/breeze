import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared/types/filters';
import { softwareVersionValueSchema } from '@breeze/shared/validators';
import { describeGroupRule } from './deviceGroupRuleText';
import { OPERATOR_OBJECT_VALUE_KEYS, SOFTWARE_VERSION_VALUE_KEYS } from './deviceGroupRuleValues';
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
  | 'text' | 'id' | 'groupId' | 'enum' | 'number' | 'dayCount' | 'boolean' | 'polarity' | 'datetime'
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
  'network.ipAddress': 'text',
  'network.publicIp': 'text',
  'network.macAddress': 'text',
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
  id: { notUuid: 'web-servers', uuidListWithName: [UUID, 'web-servers'] },
  groupId: { notUuid: 'web-servers', uuidListWithName: [UUID, 'web-servers'] },
  enum: { wrongCase: 'WINDOWS-X', numberList: [1] },
  number: {
    negative: -2.5, numericText: '7', range: { from: 1, to: 2 }, sameEnds: { from: 3, to: 3 },
    reversedRange: { from: 2, to: 1 }, dateRange: { from: '2026-01-01', to: '2026-02-01' }, rangeExtraKey: { from: 1, to: 2, unit: 'days' },
  },
  dayCount: { range: { from: 1, to: 2 }, reversedRange: { from: 2, to: 1 }, numericText: '7' },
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
    relativeZero: { amount: 0, unit: 'days' },
    relativeUnknownUnit: { amount: 3, unit: 'years' },
    relativeExtraKey: { amount: 3, unit: 'days', from: 1 },
  },
  tags: { twoItems: ['gamma-3', 'delta-4'], arrayWithEmpty: ['gamma-3', ''], numberList: [1] },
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

/** The accepted cells for each kind and operator: shape name to the exact text. Every other cell is refused. */
function accepted(kind: Kind, operator: string, label: string, definition: FilterFieldDefinition): Record<string, string> {
  const enumValue = definition.enumValues?.[0];
  switch (kind) {
    case 'text': return ({
      equals: { string: `${label} is "gamma-3"`, sample: `${label} is "gamma-3"` },
      notEquals: { string: `${label} is not "gamma-3"`, sample: `${label} is not "gamma-3"` },
      contains: { string: `${label} contains "gamma-3" ${ANY_CASE}`, sample: `${label} contains "gamma-3" ${ANY_CASE}` },
      notContains: { string: `${label} does not contain "gamma-3" ${ANY_CASE}`, sample: `${label} does not contain "gamma-3" ${ANY_CASE}` },
      startsWith: { string: `${label} starts with "gamma-3" ${ANY_CASE}`, sample: `${label} starts with "gamma-3" ${ANY_CASE}` },
      endsWith: { string: `${label} ends with "gamma-3" ${ANY_CASE}`, sample: `${label} ends with "gamma-3" ${ANY_CASE}` },
      matches: { string: `${label} matches the regular expression "gamma-3"`, sample: `${label} matches the regular expression "gamma-3"` },
      in: {
        oneItemArray: `${label} is one of ["gamma-3"]`, sampleList: `${label} is one of ["gamma-3"]`,
        twoItems: `${label} is one of ["gamma-3", "delta-4"]`,
      },
      notIn: {
        oneItemArray: `${label} is not one of ["gamma-3"]`, sampleList: `${label} is not one of ["gamma-3"]`,
        twoItems: `${label} is not one of ["gamma-3", "delta-4"]`,
      },
      isNull: { missing: `${label} is not set` },
      isNotNull: { missing: `${label} is set` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'id': return ({
      equals: { sample: `${label} is "${UUID}"` },
      in: { sampleList: `${label} is one of ["${UUID}"]` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'groupId': return ({
      equals: { sample: `${label} is "${UUID}"` },
      notEquals: { sample: `${label} is not "${UUID}"` },
      in: { sampleList: `${label} is one of ["${UUID}"]` },
      notIn: { sampleList: `${label} is not one of ["${UUID}"]` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'enum': return ({
      equals: { sample: `${label} is "${enumValue}"` },
      notEquals: { sample: `${label} is not "${enumValue}"` },
      in: { sampleList: `${label} is one of ["${enumValue}"]` },
      notIn: { sampleList: `${label} is not one of ["${enumValue}"]` },
    } as Record<string, Record<string, string>>)[operator] ?? {};
    case 'number':
    case 'dayCount': {
      const shown = kind === 'dayCount' ? `${label} (counted with fractions)` : label;
      const scalar = (words: string) => ({
        zero: `${shown} ${words} 0`, number: `${shown} ${words} 7`, sample: `${shown} ${words} 7`,
        ...(kind === 'number' ? { negative: `${shown} ${words} -2.5` } : {}),
      });
      return ({
        equals: scalar('is'),
        notEquals: scalar('is not'),
        greaterThan: scalar('is greater than'),
        greaterThanOrEquals: scalar('is at least'),
        lessThan: scalar('is less than'),
        lessThanOrEquals: scalar('is at most'),
        between: {
          range: `${shown} is between 1 and 2 (inclusive)`,
          ...(kind === 'number' ? { sameEnds: `${shown} is between 3 and 3 (inclusive)` } : {}),
        },
        isNull: { missing: `${shown} is not set` },
        isNotNull: { missing: `${shown} is set` },
      } as Record<string, Record<string, string>>)[operator] ?? {};
    }
    case 'boolean': return ({
      equals: { true: `${label} is true`, sample: `${label} is true`, false: `${label} is false` },
      notEquals: { true: `${label} is not true`, sample: `${label} is not true`, false: `${label} is not false` },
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
      const scalar = (words: string) => ({
        sample: `${label} ${words} ${day}`,
        dateTime: `${label} ${words} "2026-01-01T12:00:00Z"`,
        dateTimeFraction: `${label} ${words} "2026-01-01T12:00:00.123456Z"`,
      });
      return ({
        equals: scalar('is'),
        notEquals: scalar('is not'),
        before: scalar('is before'),
        after: scalar('is after'),
        between: { dateRange: `${label} is between ${day} and "2026-02-01T12:00:00Z" (inclusive)` },
        withinLast: {
          relative: `${label} is within the last 3 days`,
          relativeOne: `${label} is within the last 1 week`,
          relativeFraction: `${label} is within the last 1.5 hours`,
        },
        notWithinLast: {
          relative: `${label} is not within the last 3 days`,
          relativeOne: `${label} is not within the last 1 week`,
          relativeFraction: `${label} is not within the last 1.5 hours`,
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
      // contains: the engine runs a text match on the list column, which the database refuses.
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
        const expected = accepted(kind!, operator, fieldLabel(field, definition), definition);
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
      'logShippingFailing', 'networkIsolation.active', 'patches.pending', 'software.installed', 'software.vendor',
      'software.version', 'system.rebootRequired', 'warranty.status', 'workloadRuntimes',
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
