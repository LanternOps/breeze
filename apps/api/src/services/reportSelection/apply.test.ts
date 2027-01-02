import { REPORT_ROW_FIELDS } from '@breeze/shared';
import type { FilterCondition, FilterConditionGroup, FilterOperator, FilterValue, ReportSelection, ReportSelectionType } from '@breeze/shared';
import { REPORT_FILTER_CASE_NOW, reportFilterCaseRows } from '@breeze/shared/testing/reportFilterCases';
import { describe, expect, it } from 'vitest';
import type { ReportResult } from '../reportGenerationService';
import { applyReportSelection, REPORT_SELECTION_BLOCK_ROWS } from './apply';

const NOW = new Date(REPORT_FILTER_CASE_NOW);
type Row = Record<string, unknown>;

const is = (field: string, operator: FilterOperator, value: FilterValue = ''): FilterCondition => ({ field, operator, value });
const all = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const rowsOf = (type: ReportSelectionType) => reportFilterCaseRows(type, NOW).map(({ row }) => row);
const report = (type: ReportSelectionType, more: Partial<ReportResult> = {}): ReportResult => {
  const rows = rowsOf(type);
  return { rows, rowCount: rows.length, ...more };
};
const pick = (selection: Omit<ReportSelection, 'version'>): ReportSelection => ({ version: 1, ...selection });
const active = all(is('status', 'equals', 'active'));

describe('applyReportSelection', () => {
  it('filters, then picks columns in the chosen order', async () => {
    const result = await applyReportSelection(
      report('alert_summary'), 'alert_summary', pick({ filter: active, columns: ['severity', 'title'] }), NOW,
    );
    expect(result.rows).toEqual([{ severity: 'critical', title: 'Alert critical' }, { severity: 'low', title: 'Alert low' }]);
    expect(result.rows!.map((row) => Object.keys(row as Row))).toEqual([['severity', 'title'], ['severity', 'title']]);
    expect(result.rowCount).toBe(2);
    expect(result.rowCountBeforeFilter).toBe(4);
  });

  it('a filter may name a column that is not shown', async () => {
    const result = await applyReportSelection(report('alert_summary'), 'alert_summary', pick({ filter: active, columns: ['title'] }), NOW);
    expect(result.rows).toEqual([{ title: 'Alert critical' }, { title: 'Alert low' }]);
    expect(result.summary).toEqual({ critical: 1, low: 1 });
  });

  it('without columns the rows are the objects of the generator', async () => {
    const given = report('alert_summary');
    const result = await applyReportSelection(given, 'alert_summary', pick({ filter: active }), NOW);
    expect(result.rows).toHaveLength(2);
    expect(result.rows![0]).toBe(given.rows![0]);
    expect(result.rows![1]).toBe(given.rows![2]);
  });

  it('counts severities again from the filtered rows', async () => {
    const given = report('alert_summary', { summary: { critical: 2, high: 1, low: 1 } });
    const result = await applyReportSelection(given, 'alert_summary', pick({ filter: all(is('status', 'equals', 'resolved')) }), NOW);
    expect(result.summary).toEqual({ critical: 1, high: 1 });
  });

  it('counts compliance totals again and leaves the rate out', async () => {
    const summary = { totalDevices: 4, compliantDevices: 2, nonCompliantDevices: 2, complianceRate: 50 };
    const result = await applyReportSelection(
      report('compliance', { summary }), 'compliance', pick({ filter: all(is('status', 'equals', 'offline')), columns: ['hostname'] }), NOW,
    );
    expect(result.summary).toEqual({ totalDevices: 2, compliantDevices: 1, nonCompliantDevices: 1 });
  });

  it("with columns only, the generator's summary is unchanged", async () => {
    const summary = { totalDevices: 4, compliantDevices: 2, nonCompliantDevices: 2, complianceRate: 50 };
    const result = await applyReportSelection(report('compliance', { summary }), 'compliance', pick({ columns: ['hostname'] }), NOW);
    expect(result.summary).toBe(summary);
    expect(result.rows).toHaveLength(4);
    expect(result.rowCount).toBe(4);
    expect(result.rowCountBeforeFilter).toBe(4);
  });

  it('gives no summary to a type that has none', async () => {
    const result = await applyReportSelection(
      report('performance'), 'performance', pick({ filter: all(is('avgCpu', 'greaterThan', 90)) }), NOW,
    );
    expect(result.rowCount).toBe(1);
    expect(result).not.toHaveProperty('summary');
  });

  it('no match gives no rows and zero counts', async () => {
    const compliance = await applyReportSelection(report('compliance'), 'compliance', pick({ filter: all(is('hostname', 'equals', 'none')) }), NOW);
    expect(compliance).toMatchObject({ rows: [], rowCount: 0, rowCountBeforeFilter: 4 });
    expect(compliance.summary).toEqual({ totalDevices: 0, compliantDevices: 0, nonCompliantDevices: 0 });
    const alerts = await applyReportSelection(
      report('alert_summary', { summary: { critical: 2 } }), 'alert_summary', pick({ filter: all(is('severity', 'equals', 'info')) }), NOW,
    );
    // What the generator gives for a report without alerts.
    expect(alerts).toMatchObject({ rows: [], rowCount: 0, rowCountBeforeFilter: 4, summary: {} });
    expect(alerts.summary).toEqual({});
  });

  it('keeps the rest of the result, and changes nothing it was given', async () => {
    const deviceGroups = [{ id: 'g' }] as unknown as ReportResult['deviceGroups'];
    const given = report('compliance', { generatedAt: 'then', deviceGroups, summary: { totalDevices: 4 } });
    const before = structuredClone(given);
    const result = await applyReportSelection(given, 'compliance', pick({ filter: all(is('hostname', 'equals', 'fine')), columns: ['issues'] }), NOW);
    expect(result).toMatchObject({ generatedAt: 'then', deviceGroups });
    expect(given).toEqual(before);
  });

  it('gives other work a turn between blocks', async () => {
    const row = rowsOf('performance')[0]!;
    const rows = Array.from({ length: REPORT_SELECTION_BLOCK_ROWS * 3 }, () => row);
    let turns = 0;
    let done = false;
    const other = () => { turns += 1; if (!done) setImmediate(other); };
    setImmediate(other);
    const result = await applyReportSelection(
      { rows, rowCount: rows.length }, 'performance', pick({ filter: all(is('hostname', 'equals', 'idle')), columns: ['hostname'] }), NOW,
    );
    done = true;
    expect(result.rowCount).toBe(rows.length);
    // Two pauses inside each of the two passes.
    expect(turns).toBeGreaterThanOrEqual(4);
  });

  it('filters every row over the edges of the blocks', async () => {
    const row = rowsOf('performance')[0]!;
    const rows = Array.from({ length: REPORT_SELECTION_BLOCK_ROWS * 2 + 1 }, (_, avgCpu) => ({ ...row, avgCpu }));
    const result = await applyReportSelection(
      { rows, rowCount: rows.length }, 'performance', pick({ filter: all(is('avgCpu', 'greaterThanOrEquals', 1)), columns: ['avgCpu'] }), NOW,
    );
    expect(result.rows).toEqual(rows.slice(1).map(({ avgCpu }) => ({ avgCpu })));
  });

  it.each([
    ['a filter', pick({ filter: active })],
    ['columns only', pick({ columns: ['title'] })],
  ])('throws when a row lacks a published key: %s', async (_name, selection) => {
    const [first, ...rest] = rowsOf('alert_summary');
    const { ruleName: _ruleName, ...damaged } = rest[1]!;
    await expect(applyReportSelection({ rows: [first, rest[0], damaged] }, 'alert_summary', selection, NOW)).rejects.toThrow(/ruleName/);
  });

  it('refuses a damaged selection also when there is no row to read', async () => {
    const empty = { rows: [], rowCount: 0 };
    await expect(applyReportSelection(empty, 'alert_summary', pick({ filter: all(is('nope', 'equals', 'x')) }), NOW)).rejects.toThrow(/nope/);
    await expect(applyReportSelection(empty, 'alert_summary', pick({ columns: ['nope'] }), NOW)).rejects.toThrow(/nope/);
    await expect(applyReportSelection(empty, 'alert_summary', pick({ columns: [] }), NOW)).rejects.toThrow(/column/);
    await expect(applyReportSelection({}, 'alert_summary', pick({ filter: active }), NOW)).rejects.toThrow(/rows/);
  });

  it('refuses a selection that chooses nothing: it would read as "no filter"', async () => {
    await expect(applyReportSelection(report('alert_summary'), 'alert_summary', pick({}), NOW)).rejects.toThrow(/neither/);
    for (const damaged of [{ filter: null }, { filter: null, columns: ['title'] }, { filter: active, columns: null }]) {
      await expect(applyReportSelection(report('alert_summary'), 'alert_summary', pick(damaged as unknown as ReportSelection), NOW)).rejects.toThrow();
    }
  });

  it('every type can show each of its columns', async () => {
    for (const [type, fields] of Object.entries(REPORT_ROW_FIELDS) as [ReportSelectionType, (typeof REPORT_ROW_FIELDS)[ReportSelectionType]][]) {
      const columns = fields.map((field) => field.key).reverse();
      const result = await applyReportSelection(report(type), type, pick({ columns }), NOW);
      expect(Object.keys(result.rows![0] as Row), type).toEqual(columns);
      expect(result.rows, type).toEqual(rowsOf(type));
    }
  });
});
