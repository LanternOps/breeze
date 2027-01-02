import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { REPORT_ROW_FIELDS } from '@breeze/shared';
import type { FilterCondition, FilterConditionGroup, FilterOperator, FilterValue, ReportSelectionType } from '@breeze/shared';
import {
  REPORT_FILTER_CASES, REPORT_FILTER_CASE_NOW, REPORT_FILTER_WINDOW_CASES, reportFilterCaseRows,
} from '@breeze/shared/testing/reportFilterCases';
import { describe, expect, it } from 'vitest';
import { compileReportFilter } from './evaluate';

const NOW = new Date(REPORT_FILTER_CASE_NOW);
type Row = Record<string, unknown>;

const is = (field: string, operator: FilterOperator, value: FilterValue = ''): FilterCondition => ({ field, operator, value });
const all = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const any = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const compile = (type: ReportSelectionType, filter: FilterConditionGroup, now = NOW) =>
  compileReportFilter(filter, REPORT_ROW_FIELDS[type], now);
const rowOf = (type: ReportSelectionType, changes: Row = {}): Row => ({ ...reportFilterCaseRows(type, NOW)[0]!.row, ...changes });

describe('compileReportFilter', () => {
  it.each(REPORT_FILTER_CASES.map((c) => [`${c.type}: ${c.name}`, c] as const))(
    'gives the expected rows for every case of the shared table: %s',
    (_name, c) => {
      const matches = compile(c.type, c.filter);
      expect(reportFilterCaseRows(c.type, NOW).filter(({ row }) => matches(row)).map(({ key }) => key)).toEqual(c.expect);
    },
  );

  it('returns only objects it was given, in the same order', () => {
    for (const c of REPORT_FILTER_CASES) {
      const rows = reportFilterCaseRows(c.type, NOW).map(({ row }) => Object.freeze(row));
      const kept = rows.filter(compile(c.type, c.filter));
      expect(kept.every((row) => rows.includes(row)), c.name).toBe(true);
      expect(kept.map((row) => rows.indexOf(row)), c.name).toEqual(kept.map((row) => rows.indexOf(row)).sort((a, b) => a - b));
    }
  });

  it('reads a Date and its ISO text alike', () => {
    for (const c of REPORT_FILTER_CASES) {
      const asText = (row: Row) => JSON.parse(JSON.stringify(row)) as Row;
      const matches = compile(c.type, c.filter);
      expect(reportFilterCaseRows(c.type, NOW).filter(({ row }) => matches(asText(row))).map(({ key }) => key), c.name).toEqual(c.expect);
    }
  });

  it.each(REPORT_FILTER_WINDOW_CASES.map((w) => [w.name, w] as const))('takes the first instant of a window and none before it: %s', (_name, w) => {
    const value = { amount: w.amount, unit: w.unit };
    const start = new Date(w.start);
    const before = new Date(start.getTime() - 1);
    const within = compile('alert_summary', all(is('triggeredAt', 'withinLast', value)), new Date(w.now));
    const notWithin = compile('alert_summary', all(is('triggeredAt', 'notWithinLast', value)), new Date(w.now));
    const seen = (at: Date) => [within, notWithin].map((matches) => matches(rowOf('alert_summary', { triggeredAt: at })));
    expect(seen(start)).toEqual([true, false]);
    expect(seen(before)).toEqual([false, true]);
  });

  it('uses the now it is given', () => {
    const row = rowOf('alert_summary', { triggeredAt: new Date('2020-01-01T00:00:00Z') });
    const lastDay = all(is('triggeredAt', 'withinLast', { amount: 1, unit: 'days' }));
    expect(compile('alert_summary', lastDay, new Date('2020-01-01T12:00:00Z'))(row)).toBe(true);
    expect(compile('alert_summary', lastDay, new Date('2020-01-03T00:00:00Z'))(row)).toBe(false);
  });

  it('reads a time without a zone as UTC, and a day as its midnight in UTC', () => {
    const at = (triggeredAt: string) => rowOf('alert_summary', { triggeredAt });
    const from = compile('alert_summary', all(is('triggeredAt', 'between', { from: '2026-03-01', to: '2026-03-01T10:00:00.000Z' })));
    expect(['2026-02-28 23:59:59', '2026-03-01 00:00:00', '2026-03-01T10:00:00', '2026-03-01T12:00:00+02:00', '2026-03-01T10:00:01Z'].map((t) => from(at(t))))
      .toEqual([false, true, true, true, false]);
  });

  it('folds letters one by one, as the database does', () => {
    const contains = (value: string, title: string) => compile('alert_summary', all(is('title', 'contains', value)))(rowOf('alert_summary', { title }));
    // The word's last sigma is no other letter, and a dotted capital I is one i.
    expect(contains('ΟΔΟΣ', 'οδοσ')).toBe(true);
    expect(contains('ΟΔΟΣ', 'οδος')).toBe(false);
    expect(contains('i', 'İ')).toBe(true);
    expect(contains('ss', 'ß')).toBe(false);
  });

  describe('issues', () => {
    const row = (...issues: string[]) => rowOf('compliance', { issues });
    const ask = (operator: FilterOperator, value: FilterValue = '') => compile('compliance', all(is('issues', operator, value)));

    it('contains reads each entry without case', () => {
      expect([row('Device offline'), row('x', 'Device OFFLINE'), row('x'), row()].map(ask('contains', 'offline'))).toEqual([true, true, false, false]);
    });
    it('notContains is true when no entry has the text', () => {
      expect([row('Device offline'), row('x', 'Device OFFLINE'), row('x'), row()].map(ask('notContains', 'offline'))).toEqual([false, false, true, true]);
    });
    it('isEmpty and isNotEmpty look at the length', () => {
      expect([row(), row('')].map(ask('isEmpty'))).toEqual([true, false]);
      expect([row(), row('')].map(ask('isNotEmpty'))).toEqual([false, true]);
    });
    it('a missing list matches none of the four', () => {
      const missing = rowOf('compliance', { issues: null });
      expect([ask('contains', 'x'), ask('notContains', 'x'), ask('isEmpty'), ask('isNotEmpty')].map((matches) => matches(missing)))
        .toEqual([false, false, false, false]);
    });
  });

  describe('refuses what it cannot read, and never takes it for "no filter"', () => {
    const refused: [string, ReportSelectionType, FilterConditionGroup, RegExp][] = [
      ['an unknown field', 'alert_summary', all(is('siteId', 'equals', 'x')), /siteId/],
      ['a name every object has', 'alert_summary', all(is('constructor', 'equals', 'x')), /constructor/],
      ['a field that is a column only', 'device_inventory', all(is('deviceId', 'equals', 'x')), /deviceId/],
      ['an operator the field does not have', 'alert_summary', all(is('title', 'greaterThan', 1)), /greaterThan/],
      ['a regular expression', 'alert_summary', all(is('title', 'matches', '.*')), /matches/],
      ['a wrong condition behind an OR that already holds', 'alert_summary', any(is('title', 'contains', 'Alert'), is('nope', 'equals', 'x')), /nope/],
      ['an empty group', 'alert_summary', all(), /no condition/],
      ['an empty nested group', 'alert_summary', any(is('title', 'equals', 'x'), all()), /no condition/],
      ['an unknown join', 'alert_summary', { operator: 'NOT' as 'AND', conditions: [is('title', 'equals', 'x')] }, /AND or OR/],
      ['an empty list', 'alert_summary', all(is('severity', 'in', [])), /severity/],
      ['one text in place of a list', 'alert_summary', all(is('severity', 'notIn', 'low')), /severity/],
      ['a value outside a closed set', 'alert_summary', all(is('status', 'notEquals', 'bogus')), /status/],
      ['a value outside a closed set in a list', 'alert_summary', all(is('severity', 'notIn', ['low', 'bogus'])), /severity/],
      ['a number as text', 'performance', all(is('avgCpu', 'greaterThan', '5')), /avgCpu/],
      ['a yes/no as text', 'compliance', all(is('isCompliant', 'equals', 'false')), /isCompliant/],
      ['a number for a text', 'alert_summary', all(is('title', 'contains', 5)), /title/],
      ['no day', 'software_inventory', all(is('installDate', 'before', '2026-02-31')), /installDate/],
      ['a range with one end', 'alert_summary', all(is('triggeredAt', 'between', { from: '2026-01-01' } as unknown as FilterValue)), /triggeredAt/],
      ['a window of no length', 'alert_summary', all(is('triggeredAt', 'withinLast', { amount: 0, unit: 'days' })), /triggeredAt/],
      ['a window of an unknown unit', 'alert_summary', all(is('triggeredAt', 'withinLast', { amount: 1, unit: 'years' as 'days' })), /triggeredAt/],
    ];
    it.each(refused)('%s', (_name, type, filter, message) => {
      expect(() => compile(type, filter)).toThrow(message);
    });

    it('a now that is no time', () => {
      expect(() => compile('alert_summary', all(is('triggeredAt', 'withinLast', { amount: 1, unit: 'days' })), new Date(NaN))).toThrow(/now/);
    });
  });

  it('throws for a row without a published key, also one the filter does not name or does not reach', () => {
    const matches = compile('alert_summary', any(is('severity', 'equals', 'critical'), is('title', 'equals', 'x')));
    const { ruleName: _ruleName, ...noRule } = rowOf('alert_summary');
    expect(() => matches(noRule)).toThrow(/ruleName/);
    expect(() => matches(rowOf('alert_summary', { title: undefined }))).toThrow(/title/);
    expect(matches(rowOf('alert_summary', { ruleName: null }))).toBe(true);
  });

  it('throws for a row value of another type than its field, and does not put the value in the message', () => {
    const cases: [ReportSelectionType, FilterCondition, unknown][] = [
      ['performance', is('avgCpu', 'greaterThan', 5), 'secret'],
      ['alert_summary', is('title', 'contains', 'x'), 5],
      ['alert_summary', is('triggeredAt', 'before', '2026-01-01'), 'secret'],
      ['alert_summary', is('triggeredAt', 'before', '2026-01-01'), new Date(NaN)],
      ['compliance', is('isCompliant', 'equals', true), 'secret'],
      ['compliance', is('issues', 'contains', 'x'), 'secret'],
      ['compliance', is('issues', 'contains', 'x'), [5]],
    ];
    for (const [type, condition, value] of cases) {
      const run = () => compile(type, all(condition))(rowOf(type, { [condition.field]: value }));
      expect(run).toThrow(condition.field);
      expect(run).not.toThrow(/secret/);
    }
  });

  it('reads no database, no clock and no request', () => {
    const imports = (file: string) => [...readFileSync(file, 'utf8').matchAll(/(?:from|import\(?)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    const evaluator = path.join(import.meta.dirname, 'evaluate.ts');
    expect(imports(evaluator)).toEqual(['@breeze/shared']);
    expect(readFileSync(evaluator, 'utf8')).not.toMatch(/Date\.now|new Date\(\)/);
    const contract = path.resolve(import.meta.dirname, '../../../../../packages/shared/src/reportSelection');
    const files = readdirSync(contract).filter((name) => !name.endsWith('.test.ts'));
    expect(files).toContain('parse.ts');
    expect(files.flatMap((name) => imports(path.join(contract, name))).filter((from) => /(^|\/)db(\/|$)|drizzle/.test(from))).toEqual([]);
  });
});
