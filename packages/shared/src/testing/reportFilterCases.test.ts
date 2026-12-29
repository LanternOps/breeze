import { describe, expect, it } from 'vitest';
import { REPORT_ROW_FIELDS, REPORT_SELECTION_TYPES, parseReportSelection } from '../reportSelection';
import type { FilterCondition, FilterConditionGroup } from '../types/filters';
import {
  REPORT_FILTER_CASES, REPORT_FILTER_CASE_NOW, REPORT_FILTER_WINDOW_CASES, reportFilterCaseRows,
} from './reportFilterCases';

const NOW = new Date(REPORT_FILTER_CASE_NOW);
const conditionsOf = (group: FilterConditionGroup): FilterCondition[] =>
  group.conditions.flatMap((entry) => ('conditions' in entry ? conditionsOf(entry) : [entry]));
const uses = REPORT_FILTER_CASES.flatMap((c) => conditionsOf(c.filter).map((condition) => ({
  c, condition, field: REPORT_ROW_FIELDS[c.type].find((f) => f.key === condition.field)!,
})));

describe('REPORT_FILTER_CASES', () => {
  it('covers every pair of field type and operator that a field list offers', () => {
    const offered = new Set(Object.values(REPORT_ROW_FIELDS).flat().flatMap((f) => f.operators.map((op) => `${f.type} ${op}`)));
    const covered = new Set(uses.map(({ condition, field }) => `${field.type} ${condition.operator}`));
    expect([...offered].filter((pair) => !covered.has(pair))).toEqual([]);
  });

  it('covers every unit of a time window', () => {
    const units = ['days', 'hours', 'minutes', 'months', 'weeks'];
    expect([...new Set(uses.flatMap(({ condition }) => (condition.operator === 'withinLast' ? [(condition.value as { unit: string }).unit] : [])))].sort()).toEqual(units);
    expect([...new Set(REPORT_FILTER_WINDOW_CASES.map((w) => w.unit))].sort()).toEqual(units);
  });

  it('every case passes the validator, and is stored as it is written', () => {
    for (const c of REPORT_FILTER_CASES) {
      const selection = { version: 1, filter: c.filter };
      expect(parseReportSelection(c.type, selection), c.name).toEqual({ ok: true, selection });
    }
  });

  it('every row has every column of its type, and no other', () => {
    for (const type of REPORT_SELECTION_TYPES) {
      const columns = REPORT_ROW_FIELDS[type].map((f) => f.key).sort();
      const rows = reportFilterCaseRows(type, NOW);
      expect(new Set(rows.map((r) => r.key)).size, type).toBe(rows.length);
      for (const { key, row } of rows) expect(Object.keys(row).sort(), `${type} ${key}`).toEqual(columns);
    }
  });

  it('names rows that exist, in the order of the rows, and each case once', () => {
    expect(new Set(REPORT_FILTER_CASES.map((c) => `${c.type} ${c.name}`)).size).toBe(REPORT_FILTER_CASES.length);
    for (const c of REPORT_FILTER_CASES) {
      const keys = reportFilterCaseRows(c.type, NOW).map((r) => r.key);
      expect(keys.filter((key) => c.expect.includes(key)), c.name).toEqual(c.expect);
    }
  });

  it('asks each negative operator of a missing value, which it does not match', () => {
    const negative = ['notEquals', 'notContains', 'notIn', 'notWithinLast'];
    const offered = new Set(Object.values(REPORT_ROW_FIELDS).flat()
      .filter((f) => f.operators.includes('isNull'))
      .flatMap((f) => f.operators.filter((op) => negative.includes(op)).map((op) => `${f.type} ${op}`)));
    const asked = new Set(uses.filter(({ c, condition }) => {
      const missing = reportFilterCaseRows(c.type, NOW).filter(({ row }) => row[condition.field] === null);
      return c.filter.conditions.length === 1 && missing.length > 0 && missing.every(({ key }) => !c.expect.includes(key));
    }).map(({ condition, field }) => `${field.type} ${condition.operator}`));
    expect([...offered].filter((pair) => !asked.has(pair))).toEqual([]);
  });

  it('leaves out of the SQL half exactly the cases on a list', () => {
    for (const c of REPORT_FILTER_CASES) {
      const onList = uses.some((use) => use.c === c && use.field.type === 'array');
      expect(c.sql, c.name).toBe(!onList);
    }
  });
});
