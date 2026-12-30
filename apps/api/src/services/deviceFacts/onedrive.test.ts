/**
 * The OneDrive facts (#15690): what each takes, and the SQL it becomes. What
 * they find on real rows: `deviceListOneDriveFacts.integration.test.ts`.
 */
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS, type DeviceFactField } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { FilterValueError } from '../filterSqlBase';
import { deviceFactCompiler, deviceFactRead } from './index';
import { onedriveFacts } from './onedrive';
import { readyDeviceFactField } from './ready';

const dialect = new PgDialect();
const render = (query: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(query);
  return { text: text.replace(/\s+/g, ' '), params };
};
const { fields } = DEVICE_FACTS.onedrive;
const compile = (name: string, operator: string, value?: unknown) => onedriveFacts.compilers[`onedrive.${name}`]!.compile(operator, value);

const OPERATORS = [
  'equals', 'notEquals', 'in', 'notIn', 'contains', 'notContains', 'startsWith', 'endsWith', 'matches', 'between',
  'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'before', 'after', 'withinLast', 'notWithinLast',
  'isNull', 'isNotNull', 'isEmpty', 'isNotEmpty', 'hasAny', 'hasAll', '',
];
function sample(field: DeviceFactField, operator: string): unknown {
  if (operator === 'withinLast' || operator === 'notWithinLast') return { amount: 7, unit: 'days' };
  return { boolean: true, number: 3, string: 'x', enum: field.values?.[0], datetime: '2026-12-01' }[field.type];
}

const KNOWN = ['kfmProtected', 'kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'];
/** Facts whose condition reads the shared read; the others stand on the device alone. */
const SHARED = KNOWN;

describe('the OneDrive facts', () => {
  it('are ready, each with a compiler and none beside them', () => {
    expect(Object.keys(onedriveFacts.compilers).sort()).toEqual(fields.map(({ key }) => key).sort());
    for (const field of fields) {
      expect(readyDeviceFactField(field.key), field.key).toBe(field);
      expect(deviceFactCompiler(field.key), field.key).toMatchObject({ family: 'onedrive' });
    }
  });

  it('takes exactly the operators of the shared definition', () => {
    for (const field of fields) {
      const { compile: run } = onedriveFacts.compilers[field.key]!;
      const taken = OPERATORS.filter((operator) => {
        try {
          run(operator, sample(field, operator));
          return true;
        } catch (error) {
          expect(error, `${field.key} ${operator}`).toBeInstanceOf(FilterValueError);
          return false;
        }
      });
      expect(taken.sort(), field.key).toEqual([...field.operators].sort());
    }
  });

  it('counts and folder protection take is unknown, whatever value comes with it', () => {
    for (const name of KNOWN) {
      const unknown = render(compile(name, 'isNull')).text;
      // Only a device that reported: without a state every value is NULL too.
      expect(unknown, name).toMatch(/^\(list_filter_onedrive\.reported AND .* IS NULL\) IS TRUE$/);
      expect(render(compile(name, 'isNotNull')).text, name).toMatch(/^\(.* IS NOT NULL\) IS TRUE$/);
      expect(render(compile(name, 'isNull', 'x')).text, name).toBe(unknown);
    }
    for (const name of ['reported', 'signedIn', 'filesOnDemandOn']) {
      expect(() => compile(name, 'isNull'), name).toThrow(FilterValueError);
    }
  });

  it('"is not" on folder protection asks for a report, and also takes one without the value', () => {
    expect(render(compile('kfmProtected', 'notEquals', true)).text).toMatch(/^\(list_filter_onedrive\.reported AND \(.*\) IS NOT TRUE\) IS TRUE$/);
    expect(render(compile('kfmProtected', 'notEquals', false)).text).toMatch(/^\(list_filter_onedrive\.reported AND \(.*\) IS NOT FALSE\) IS TRUE$/);
    // "Is" takes only a known value.
    for (const value of [true, false]) expect(render(compile('kfmProtected', 'equals', value)).text).not.toMatch(/IS NOT|reported/);
    // A number stays the exception: "is not 3" leaves the unknown out.
    expect(render(compile('driftCount', 'notEquals', 3)).text).toBe('(list_filter_onedrive.drift_count <> $1) IS TRUE');
  });

  it('refuses a value the fact cannot take, naming the fact', () => {
    const refusals: Array<[string, string, unknown]> = [
      ['reported', 'equals', 'yes'], ['signedIn', 'equals', undefined], ['kfmProtected', 'notEquals', 1], ['kfmProtected', 'equals', null],
      ['driftCount', 'equals', -1], ['driftCount', 'equals', 1.5], ['driftCount', 'equals', '2'], ['mountedCount', 'greaterThan', 2 ** 31],
      ['lastReportedAt', 'after', 'yesterday'], ['lastReportedAt', 'before', '0000-01-01'],
      ['lastReportedAt', 'withinLast', { amount: 0, unit: 'days' }], ['lastReportedAt', 'withinLast', { amount: 3, unit: 'years' }],
      ['lastReportedAt', 'withinLast', { amount: 3, unit: 'constructor' }], ['lastReportedAt', 'notWithinLast', { amount: 40_000, unit: 'days' }],
    ];
    for (const [name, operator, value] of refusals) {
      const run = () => compile(name, operator, value);
      expect(run, `${name} ${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
      expect(run).toThrow(`onedrive.${name}`);
    }
  });

  it('the shared read is one object, one row per device of the device\'s own organization', () => {
    expect(Object.entries(onedriveFacts.compilers).filter(([, c]) => c.sharedRead).map(([key]) => key).sort())
      .toEqual(SHARED.map((name) => `onedrive.${name}`).sort());
    const read = deviceFactRead('onedrive')!;
    expect(onedriveFacts.read!()).toBe(read);
    const { text } = render(read);
    expect(text).toMatch(/^LEFT JOIN LATERAL \(.*OFFSET 0 \) list_filter_onedrive ON true$/);
    expect(text).toContain('ods.device_id = "devices"."id" AND ods.org_id IS NOT DISTINCT FROM "devices"."org_id"');
  });
});
