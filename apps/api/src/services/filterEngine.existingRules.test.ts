/**
 * What the engine, the rule check and the device list make of every rule that
 * existed before device facts (#15690): the same SQL, the same parameters and
 * the same refusals. The snapshots were recorded from the code before facts
 * were read, so a difference is a changed answer for a stored rule. Every fact
 * family is ready here, and a fact compiled in place of an existing field
 * throws.
 */
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { eq, sql, type SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator } from '@breeze/shared/types/filters';

const { database, statements } = vi.hoisted(() => ({ database: {} as Record<string, unknown>, statements: [] as string[] }));
vi.mock('../db', () => ({ db: database }));
vi.mock('./deviceFacts', async () => {
  const { deviceFactFamilyOf } = await import('@breeze/shared');
  const compile = (): never => { throw new Error('a fact was compiled for a rule that has none'); };
  return {
    deviceFactCompiler: (key: string) => (deviceFactFamilyOf(key) ? { compile, family: deviceFactFamilyOf(key) } : undefined),
    deviceFactRead: () => undefined,
  };
});
vi.mock('./deviceFacts/ready', async () => {
  const { deviceFactField } = await import('@breeze/shared');
  return { readyDeviceFactField: deviceFactField };
});

import {
  buildConditionSQL, buildGroupSQL, deviceMatchesFilter, evaluateFilter, evaluateFilterInOrgs, evaluateFilterWithPreview, FILTER_FIELDS,
  getExecutionRefusedFieldsUsed, getFieldDefinition, validateFilter,
} from './filterEngine';
import { countsStatement } from './deviceListQuery/counts';
import { compileDeviceListFilterParts, validateDeviceListFilter } from './deviceListQuery/filter';
import { compileDeviceListQuery } from './deviceListQuery/run';
import type { DeviceListAuth } from './deviceListQuery/scope';
import { checkRequestCondition, checkRequestRule } from './requestRule';

const ORG = '0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e01';
const SITE = '0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e02';
const GROUP = '0b5f3c1e-7a2d-4c3b-9e8f-1a2b3c4d5e03';

const dialect = new PgDialect();
/** One line of plain ASCII: the engine's trim list holds every Unicode space. */
const line = (text: string): string => text.replace(/[ \n\t]+/g, ' ')
  .replace(/[^ -~]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const text = (query: SQL): string => {
  const { sql: statement, params } = dialect.sqlToQuery(query);
  return line(`${statement} -- ${JSON.stringify(params)}`);
};
const answer = (run: () => string): string => {
  try { return run(); } catch (error) { return `${(error as Error).name}: ${(error as Error).message}`; }
};

const FIELDS: FilterFieldDefinition[] = [...FILTER_FIELDS, getFieldDefinition('custom.owner')!];
const OPERATORS: FilterOperator[] = [
  'equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'contains', 'notContains', 'startsWith',
  'endsWith', 'matches', 'in', 'notIn', 'hasAny', 'hasAll', 'isEmpty', 'isNotEmpty', 'isNull', 'isNotNull', 'before', 'after', 'between',
  'withinLast', 'notWithinLast', 'below', 'atLeast',
];

/** One value the field reads. */
function one(field: FilterFieldDefinition): unknown {
  if (field.key === 'software.version') return { name: 'App', version: '10.0.5' };
  if (['orgId', 'siteId', 'groupId'].includes(field.key)) return GROUP;
  if (field.enumValues) return field.enumValues[0];
  return { string: 'a%b', number: 3, boolean: true, date: '2026-01-31', datetime: '2026-01-31', array: 'docker', enum: 'x' }[field.type];
}

function valueFor(field: FilterFieldDefinition, operator: FilterOperator): unknown {
  if (['in', 'notIn', 'hasAny', 'hasAll'].includes(operator)) return field.enumValues ? field.enumValues.slice(0, 2) : [one(field)];
  if (operator === 'between') return { from: one(field), to: one(field) };
  if (operator === 'withinLast' || operator === 'notWithinLast') return { amount: 7, unit: 'days' };
  if (['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'].includes(operator)) return null;
  return one(field);
}

const condition = (field: string, operator: FilterOperator, value: unknown) => ({ field, operator, value }) as FilterCondition;
const group = (operator: 'AND' | 'OR', ...conditions: Array<FilterCondition | FilterConditionGroup>) => ({ operator, conditions }) as FilterConditionGroup;

const EXISTING: FilterCondition[] = FIELDS.flatMap((field) => field.operators.map((operator) => condition(field.key, operator, valueFor(field, operator))));
/** Values that are refused, or read in a way of their own. */
const ODD_VALUES: unknown[] = ['', 'zzz', '3', 1.5, -1, false, 'no', null, undefined, [], ['a', 'b'], { from: 1 }, { amount: 0, unit: 'days' }];

/** The engine's own shape of a rule, written out: an AND is its parts joined, an OR is in parentheses. */
function shape(rule: FilterConditionGroup): SQL {
  if (rule.conditions.length === 0) return sql`TRUE`;
  const parts = rule.conditions.map((node) => ('conditions' in node ? shape(node) : buildConditionSQL(node)));
  return rule.operator === 'AND' ? sql.join(parts, sql` AND `) : sql`(${sql.join(parts, sql` OR `)})`;
}

describe('rules without a device fact', () => {
  it('the table holds every operator of every existing field', () => {
    expect(EXISTING.length).toBe(FIELDS.reduce((sum, field) => sum + field.operators.length, 0));
    expect(EXISTING.length).toBeGreaterThan(350);
    expect(new Set(FIELDS.map((field) => field.type))).toEqual(new Set(['string', 'number', 'boolean', 'datetime', 'array', 'enum']));
  });

  it('each condition gives the same SQL as before', () => {
    expect(EXISTING.map((node) => `${node.field} ${node.operator}: ${answer(() => text(buildConditionSQL(node)))}`)).toMatchSnapshot();
  });

  it('a rule gives the same SQL as before, as AND, OR and nested', () => {
    EXISTING.forEach((node, index) => {
      const next = EXISTING[(index + 7) % EXISTING.length]!;
      const last = EXISTING[(index + 101) % EXISTING.length]!;
      for (const rule of [
        group('AND', node), group('OR', node),
        group('AND', node, next, last), group('OR', node, next, last),
        group('AND', node, group('OR', next, last)), group('OR', node, group('AND', next, last)),
        group('AND', node, group('AND', next, group('OR', last, node))), group('OR', group('AND', node, next), group('AND', last, group('OR', node, next))),
        group('AND', node, group('AND')),
      ]) {
        const compiled = answer(() => text(buildGroupSQL(rule)));
        expect(compiled, JSON.stringify(rule)).toBe(answer(() => text(shape(rule))));
        // The list compiles such a rule the same way and reads nothing beside it.
        const parts = compileDeviceListFilterParts(rule);
        expect(text(parts.condition)).toBe(compiled);
        expect(parts.reads.size + parts.own.length).toBe(0);
      }
    });
  });

  it('every other operator and value has the same answer as before', () => {
    const known = (rule: FilterCondition) => {
      const read = (value: unknown) => JSON.stringify(value) ?? 'undefined';
      const whole = group('AND', rule);
      return [
        answer(() => text(buildConditionSQL(rule))),
        read(validateFilter(rule)), read(validateFilter(rule, { storedRule: true })),
        answer(() => read(checkRequestRule(whole))), answer(() => read(checkRequestRule(whole, { stored: whole }))), answer(() => read(checkRequestCondition(rule))),
        answer(() => read(validateDeviceListFilter(whole))),
      ].join(' | ');
    };
    const table = FIELDS.map((field) => {
      const rules = OPERATORS.flatMap((operator) => [valueFor(field, operator), ...ODD_VALUES].map((value) => condition(field.key, operator, value)));
      const answers = rules.map((rule) => `${rule.operator} ${JSON.stringify(rule.value)}: ${known(rule)}`);
      return `${field.key}: ${answers.length} answers, ${fingerprint(answers.join('\n'))}`;
    });
    expect(table).toMatchSnapshot();
  });

  it('the catalog entry of each field is the same as before', () => {
    expect(FIELDS.map((field) => line(JSON.stringify(getFieldDefinition(field.key))))).toMatchSnapshot();
    for (const key of ['nope', 'securityStatus.status', 'custom.', 'constructor']) expect(getFieldDefinition(key), key).toBeUndefined();
  });

  it('the same fields are refused for execution targets', () => {
    expect(getExecutionRefusedFieldsUsed(FIELDS.map((field) => field.key))).toMatchSnapshot();
  });
});

/** FNV-1a, twice: a readable table of every refusal would be thousands of lines. */
function fingerprint(value: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b ^ value.charCodeAt(i), 0x811c9dc5) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

const SAMPLE_RULES: Record<string, FilterConditionGroup> = {
  and: group('AND', condition('osType', 'equals', 'windows'), condition('hostname', 'contains', 'pc')),
  or: group('OR', condition('hardware.cpuCores', 'greaterThan', 4), condition('tags', 'hasAny', ['a', 'b'])),
  nested: group('AND', condition('patches.pending', 'equals', 'yes'), group('OR', condition('software.installed', 'contains', 'x'), condition('groupId', 'notIn', [GROUP]))),
};

describe('whole statements, with and without a site', () => {
  it('each evaluation sends the same statement as before', async () => {
    const recorder = drizzle(async (statement, params) => {
      statements.push(line(`${statement} -- ${JSON.stringify(params)}`));
      return { rows: [] };
    });
    const tx: Record<string, unknown> = {
      select: recorder.select.bind(recorder),
      execute: async () => [{ prior_ms: 0 }],
      transaction: (run: (inner: unknown) => unknown) => run(tx),
    };
    database.transaction = tx.transaction;
    for (const rule of Object.values(SAMPLE_RULES)) {
      for (const allowedSiteIds of [undefined, [SITE], []]) {
        for (const excludeDecommissioned of [false, true]) {
          await evaluateFilter(rule, { orgId: ORG, allowedSiteIds, excludeDecommissioned });
          await evaluateFilterInOrgs(rule, { orgIds: [ORG], allowedSiteIds, excludeDecommissioned });
          await evaluateFilterWithPreview(rule, { orgId: ORG, allowedSiteIds, excludeDecommissioned });
        }
      }
      await deviceMatchesFilter(GROUP, rule, { excludeDecommissioned: true });
    }
    expect(statements).toHaveLength(3 * (3 * 2 * 4 + 1));
    expect(statements).toMatchSnapshot();
  });

  it('the list and its tile counts compile the same conditions as before', () => {
    const auth = { scope: 'partner', partnerId: ORG, orgId: null, accessibleOrgIds: [ORG], canAccessOrg: () => true, orgCondition: (column: PgColumn) => eq(column, ORG) } as unknown as DeviceListAuth;
    const out: string[] = [];
    for (const [name, filter] of Object.entries(SAMPLE_RULES)) {
      for (const allowedSiteIds of [undefined, [SITE]]) {
        const compiled = compileDeviceListQuery(auth, { allowedSiteIds } as never, {
          scope: { orgIds: [ORG], ...(allowedSiteIds ? { siteIds: allowedSiteIds } : {}) }, class: 'all', filter,
          page: 1, pageSize: 50,
        } as never);
        const parts = compileDeviceListFilterParts(filter, compiled.projections.filterFields, compiled.projections.filterReads);
        const count = { agent: parts.condition, agentReads: parts.reads, network: sql`FALSE`, manual: sql`FALSE` };
        out.push(`${name} ${allowedSiteIds ? 'site' : 'no site'}: ${text(compiled.where.agent)}`, text(compiled.where.network), text(compiled.where.manual),
          text(countsStatement(compiled, [count, count])));
      }
    }
    expect(out).toMatchSnapshot();
  });
});
