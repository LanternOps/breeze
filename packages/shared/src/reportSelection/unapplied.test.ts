import { describe, expect, it } from 'vitest';
import { REPORT_TYPES } from '../reportTypes';
import { isReportSelectionType } from './types';
import { unappliedReportRules } from './unapplied';

const rule = (field: string, value: string, operator = 'is', logic = 'and') => ({ id: `f-${field}`, logic, field, operator, value });

describe('unappliedReportRules', () => {
  it('a filter rule with a value', () => {
    expect(unappliedReportRules('device_inventory', { filterConditions: [rule('hostname', 'srv', 'contains')] }))
      .toEqual([{ join: null, field: 'hostname', operator: 'contains', value: 'srv' }]);
  });

  it('a rule whose value was stored as a number', () => {
    expect(unappliedReportRules('performance', { filterConditions: [{ field: 'cpu', operator: 'gt', value: 90 }] }))
      .toEqual([{ join: null, field: 'cpu', operator: 'gt', value: '90' }]);
  });

  it('a severity in legacyFilters that filters does not hold', () => {
    expect(unappliedReportRules('alert_summary', { legacyFilters: { severity: ['critical', 'high'] } }))
      .toEqual([{ join: null, field: 'severity', operator: 'is', value: 'critical, high' }]);
    expect(unappliedReportRules('alert_summary', { legacyFilters: { severity: ['critical', 'high'] }, filters: { severity: ['critical'] } }))
      .toEqual([{ join: null, field: 'severity', operator: 'is', value: 'high' }]);
  });

  it('a severity that filters already holds does not count', () => {
    expect(unappliedReportRules('alert_summary', { legacyFilters: { severity: ['critical'] }, filters: { severity: ['high', 'critical'] } })).toEqual([]);
  });

  it('a data source platform other than all', () => {
    expect(unappliedReportRules('device_inventory', { dataSource: { platform: 'windows' } }))
      .toEqual([{ join: null, field: 'platform', operator: 'is', value: 'windows' }]);
    expect(unappliedReportRules('device_inventory', { dataSource: { platform: 'all' } })).toEqual([]);
  });

  it('a data source alert severity other than all', () => {
    expect(unappliedReportRules('alert_summary', { dataSource: { severity: 'critical' } }))
      .toEqual([{ join: null, field: 'severity', operator: 'is', value: 'critical' }]);
    expect(unappliedReportRules('alert_summary', { dataSource: { severity: 'all' } })).toEqual([]);
  });

  it('reads both places of a severity as one list, as the old preview did', () => {
    const legacyFilters = { severity: ['critical', 'high'] };
    expect(unappliedReportRules('alert_summary', { legacyFilters, dataSource: { severity: 'low' } }))
      .toEqual([{ join: null, field: 'severity', operator: 'is', value: 'critical, high, low' }]);
    expect(unappliedReportRules('alert_summary', { legacyFilters, dataSource: { severity: 'critical' } }))
      .toEqual([{ join: null, field: 'severity', operator: 'is', value: 'critical, high' }]);
  });

  it('a data source choice that filters already holds does not count', () => {
    expect(unappliedReportRules('alert_summary', { dataSource: { severity: 'critical' }, filters: { severity: ['critical', 'high'] } })).toEqual([]);
    expect(unappliedReportRules('device_inventory', { dataSource: { platform: 'windows' }, filters: { osTypes: ['windows'] } })).toEqual([]);
    // The old preview showed one platform; the report has two.
    expect(unappliedReportRules('device_inventory', { dataSource: { platform: 'windows' }, filters: { osTypes: ['windows', 'linux'] } })).toHaveLength(1);
  });

  it('a rule without a value does not count', () => {
    expect(unappliedReportRules('device_inventory', { filterConditions: [rule('hostname', ''), rule('os', '  ')] })).toEqual([]);
  });

  it('alert status, time window and columns do not count', () => {
    expect(unappliedReportRules('alert_summary', {
      columns: ['alert_id', 'severity'], groupBy: 'severity', chartType: 'bar', aggregation: { type: 'count' },
      dataSource: { timeWindow: 'last_7d', severity: 'all', status: 'open', source: 'security' },
      filters: { severity: ['critical'] }, dateRange: { preset: 'last_30_days' }, filterConditions: [],
    })).toEqual([]);
    expect(unappliedReportRules('performance', { dataSource: { source: 'auth', timeWindow: 'last_24h', region: 'emea' } })).toEqual([]);
  });

  it('a selection.filter means nothing is unapplied', () => {
    const filterConditions = [rule('severity', 'critical')];
    const filter = { operator: 'AND', conditions: [{ field: 'severity', operator: 'equals', value: 'critical' }] };
    expect(unappliedReportRules('alert_summary', { filterConditions, selection: { version: 1, filter } })).toEqual([]);
  });

  it('selection with only columns leaves the rules unapplied', () => {
    expect(unappliedReportRules('alert_summary', {
      filterConditions: [rule('severity', 'critical')], selection: { version: 1, columns: ['title'] },
    })).toHaveLength(1);
  });

  it('keeps the and/or of each rule', () => {
    expect(unappliedReportRules('alert_summary', {
      filterConditions: [rule('severity', 'critical', 'is', 'or'), rule('device', 'srv', 'contains', 'or'), rule('status', 'open', 'is_not')],
      dataSource: { severity: 'high' },
    })).toEqual([
      { join: null, field: 'severity', operator: 'is', value: 'critical' },
      { join: 'or', field: 'device', operator: 'contains', value: 'srv' },
      { join: 'and', field: 'status', operator: 'is_not', value: 'open' },
      { join: 'and', field: 'severity', operator: 'is', value: 'high' },
    ]);
    // The rule before it says nothing, so the first one that does has nothing to join.
    expect(unappliedReportRules('alert_summary', { filterConditions: [rule('rule', ''), rule('device', 'srv', 'is', 'or')] }))
      .toEqual([{ join: null, field: 'device', operator: 'is', value: 'srv' }]);
  });

  it('only the types that take a selection have any', () => {
    for (const type of [...REPORT_TYPES, 'constructor']) {
      expect(unappliedReportRules(type, { filterConditions: [rule('hostname', 'srv')] }).length, type).toBe(isReportSelectionType(type) ? 1 : 0);
    }
  });

  it('a damaged config gives none', () => {
    for (const config of [
      null, undefined, 'x', 7, [], {}, { filterConditions: 'x' }, { filterConditions: [null, 3, 'x', [], {}] },
      { filterConditions: [{ field: 'hostname' }, { value: 'srv' }, { field: '', value: 'x' }, { field: 'a', value: { b: 1 } }] },
      { legacyFilters: null }, { legacyFilters: [] }, { legacyFilters: { severity: 'critical' } }, { legacyFilters: { severity: [null, 4, ''] } },
      { dataSource: 'x' }, { dataSource: { severity: 5, platform: null } }, { dataSource: { severity: '' } },
    ]) {
      for (const type of ['alert_summary', 'device_inventory']) expect(unappliedReportRules(type, config), JSON.stringify(config)).toEqual([]);
    }
  });

  it('a damaged part does not hide a rule beside it', () => {
    expect(unappliedReportRules('alert_summary', {
      filterConditions: [null, { field: 'device', value: 'srv' }], filters: 'x', selection: 'x', legacyFilters: { severity: ['low'] },
    })).toEqual([
      { join: null, field: 'device', operator: 'is', value: 'srv' },
      { join: 'and', field: 'severity', operator: 'is', value: 'low' },
    ]);
  });
});
