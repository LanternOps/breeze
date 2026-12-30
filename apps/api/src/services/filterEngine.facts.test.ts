/**
 * Device facts in the filter engine (#15690): a rule reads each family once
 * per device, a plain condition stays where an index serves it, and no fact
 * selects devices to run something on.
 *
 * Rules without a fact: `filterEngine.existingRules.test.ts`.
 */
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_KEYS, type FilterCondition, type FilterConditionGroup, type FilterOperator } from '@breeze/shared';
import { deviceFactTestRegistry } from './deviceFactTestFamily';

const { facts } = vi.hoisted(() => ({ facts: {} as { registry: ReturnType<typeof deviceFactTestRegistry> } }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('./deviceFacts', () => ({
  deviceFactCompiler: (key: string) => facts.registry?.deviceFactCompiler(key),
  deviceFactRead: (family: 'security') => facts.registry?.deviceFactRead(family),
}));
vi.mock('./deviceFacts/ready', async () => ({ readyDeviceFactField: (await import('@breeze/shared')).deviceFactField }));

import { buildConditionSQL, buildGroupSQL, FilterValueError, getExecutionRefusedFieldsUsed, isExecutionRefusedFilterField } from './filterEngine';
import { inlineFilterHasExecutionRefusedFields } from './executionTargetGating';
import * as base from './filterSqlBase';
import { DEVICE_LIST_PROJECTIONS } from './deviceListQuery/projections';
import { countValue } from './deviceListQuery/projections/patch';

facts.registry = deviceFactTestRegistry();
facts.registry.use(DEVICE_LIST_PROJECTIONS);

const dialect = new PgDialect();
const render = (query: SQL) => {
  const { sql: statement, params } = dialect.sqlToQuery(query);
  return { text: statement.replace(/\s+/g, ' '), params };
};
const is = (field: string, value: unknown, operator: FilterOperator = 'equals') => ({ field, operator, value }) as FilterCondition;
const group = (operator: 'AND' | 'OR', ...conditions: Array<FilterCondition | FilterConditionGroup>) => ({ operator, conditions }) as FilterConditionGroup;
const count = (text: string, part: string) => text.split(part).length - 1;

const OS = is('osType', 'windows');
const HOST = is('hostname', 'pc', 'contains');
const FOLDERS = is('onedrive.kfmProtected', false);
const MOUNTED = is('onedrive.mountedCount', 2, 'greaterThan');
const REPORTED = is('securityStatus.reported', true);
const DRIFT = is('onedrive.driftCount', 0, 'greaterThan');

const reads = (text: string) => count(text, `LEFT JOIN LATERAL`);

describe('one read per device', () => {
  it('two conditions share one read, inside OR and nested groups too', () => {
    const rules = {
      and: group('AND', FOLDERS, MOUNTED),
      or: group('OR', FOLDERS, MOUNTED),
      nested: group('OR', HOST, group('AND', FOLDERS, group('OR', MOUNTED, OS))),
      twice: group('AND', group('AND', FOLDERS), group('OR', FOLDERS, group('AND', MOUNTED, FOLDERS))),
    };
    for (const [name, rule] of Object.entries(rules)) {
      const { text } = render(buildGroupSQL(rule));
      expect(count(text, 'FROM (SELECT 1) filter_row'), name).toBe(1);
      expect(reads(text), name).toBe(reads(render(buildGroupSQL(group('AND', FOLDERS))).text));
    }
  });

  it('a plain condition stays outside the read', () => {
    const { text, params } = render(buildGroupSQL(group('AND', FOLDERS, OS, group('AND', HOST, MOUNTED))));
    expect(text).toMatch(/^"devices"\."os_type" = \$1 AND "devices"\."hostname" ILIKE \$2 AND \(SELECT /);
    expect(params.slice(0, 2)).toEqual(['windows', '%pc%']);
    // A fact that reads nothing shared stands on `devices` as well.
    expect(render(buildGroupSQL(group('AND', FOLDERS, REPORTED))).text).toMatch(new RegExp(`^${escaped(render(buildConditionSQL(REPORTED)).text)} AND \\(SELECT `));
    expect(render(buildGroupSQL(group('AND', REPORTED, OS))).text).not.toContain('filter_row');
  });

  it('an OR with a shared fact goes in whole, and a TRUE group keeps its place', () => {
    expect(render(buildGroupSQL(group('AND', OS, group('OR', HOST, FOLDERS)))).text)
      .toMatch(/^"devices"\."os_type" = \$1 AND \(SELECT \("devices"\."hostname" ILIKE \$2 OR /);
    expect(render(buildGroupSQL(group('OR', group('AND'), FOLDERS))).text).toMatch(/^\(SELECT \(TRUE OR /);
  });

  it('each family is read once, and only the families the rule names', () => {
    const one = (rule: FilterCondition) => reads(render(buildGroupSQL(group('AND', rule))).text);
    expect(one(DRIFT)).toBeGreaterThan(0);
    // The security facts stand on `devices`: beside them only the other family is read.
    expect(one(REPORTED)).toBe(0);
    expect(reads(render(buildGroupSQL(group('OR', FOLDERS, REPORTED, DRIFT, MOUNTED))).text)).toBe(one(DRIFT));
  });

  it("two families that each have a read bring their own, whatever the order", () => {
    // No second ready family has a read: a security fact stands in, compiled on the projection's own read.
    const whole = facts.registry;
    const onReport = DEVICE_LIST_PROJECTIONS.securityStatus!.filterFields!['securityStatus.adminAccounts']!;
    facts.registry = {
      ...whole,
      deviceFactCompiler: (key) => (key === 'securityStatus.threatsDetected'
        ? { family: 'security', sharedRead: true, compile: (operator, value) => onReport.compile(operator, value, {}) }
        : whole.deviceFactCompiler(key)),
    };
    try {
      const THREATS = is('securityStatus.threatsDetected', 2, 'greaterThan');
      const alone = (rule: FilterCondition) => render(buildGroupSQL(group('AND', rule))).text;
      expect(alone(THREATS)).toContain('"security_status"');
      expect(alone(DRIFT)).not.toContain('"security_status"');
      for (const conditions of [[THREATS, DRIFT, FOLDERS, THREATS], [DRIFT, THREATS]]) {
        const { text } = render(buildGroupSQL(group('OR', ...conditions)));
        expect(reads(text)).toBe(reads(alone(THREATS)) + reads(alone(DRIFT)));
        expect(count(text, 'FROM "security_status"') + count(text, 'JOIN "security_status"')).toBe(1);
        expect(count(text, 'FROM (SELECT 1) filter_row')).toBe(1);
      }
    } finally {
      facts.registry = whole;
    }
  });

  it('one condition alone brings its read with it', () => {
    const alone = render(buildConditionSQL(FOLDERS));
    expect(alone).toEqual(render(buildGroupSQL(group('AND', FOLDERS))));
    expect(alone.text).toMatch(/^\(SELECT .* FROM \(SELECT 1\) filter_row LEFT JOIN LATERAL /);
    expect(render(buildConditionSQL(REPORTED)).text).not.toContain('filter_row');
  });

  it('a value the fact cannot take is refused as the engine refuses a value', () => {
    expect(() => buildGroupSQL(group('AND', OS, group('OR', is('securityStatus.firewallEnabled', 'yes'))))).toThrow(FilterValueError);
    expect(() => buildConditionSQL(is('onedrive.mountedCount', 1.5))).toThrow(FilterValueError);
  });

  it('a fact whose family has no read is a fault of ours, not a rule that matches nothing', () => {
    const broken = { ...facts.registry, deviceFactRead: () => undefined };
    const whole = facts.registry;
    facts.registry = broken;
    try {
      expect(() => buildGroupSQL(group('AND', FOLDERS))).toThrow(/shares a read/);
    } finally {
      facts.registry = whole;
    }
  });
});

describe('execution targets', () => {
  it('every fact is refused for execution targets', () => {
    expect(DEVICE_FACT_KEYS.length).toBeGreaterThan(15);
    expect(getExecutionRefusedFieldsUsed(DEVICE_FACT_KEYS)).toEqual(DEVICE_FACT_KEYS);
    expect(isExecutionRefusedFilterField('osType')).toBe(false);
    expect(inlineFilterHasExecutionRefusedFields(group('AND', OS, group('OR', HOST, FOLDERS)))).toEqual(['hostname', 'onedrive.kfmProtected']);
  });
});

describe('what the engine and the facts build on', () => {
  it('is one function each, under its old name too', () => {
    expect(FilterValueError).toBe(base.FilterValueError);
    expect(countValue).toBe(base.countValue);
  });
});

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
