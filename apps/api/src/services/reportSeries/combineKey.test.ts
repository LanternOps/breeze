import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REPORT_SELECTION_TYPES, type ReportType } from '@breeze/shared';
import {
  canonicalize,
  combineGroupKey,
  normalizeCombineConfig,
  normalizeEmail,
  seriesConfigFrom,
  type CombineCadence,
  type CombineFormat,
} from './combineKey';

/** What ReportBuilder.tsx:1451-1480 persists for a legacy builder type. */
const builderConfig = {
  builderType: 'template',
  dataSource: 'alerts',
  columns: ['severity', 'title', 'createdAt'],
  filterConditions: [{ id: 'filter-1a2b', logic: 'and', field: 'severity', operator: 'is', value: 'critical' }],
  groupBy: '',
  aggregation: { type: 'count' },
  chartType: 'table',
  schedule: { time: '08:00', day: 'monday', date: '1' },
  exportFormats: ['pdf'],
  emailRecipients: ['cc@msp.test'],
  saveTemplate: false,
};

function keyOf(
  config: unknown,
  type: ReportType = 'alert_summary',
  cadence: CombineCadence = 'weekly',
  format: CombineFormat = 'pdf',
) {
  const normalized = normalizeCombineConfig(type, cadence, config);
  if (!normalized) throw new Error('config did not normalize');
  return combineGroupKey({ type, format, schedule: cadence, canonicalConfig: normalized.canonical });
}

describe('canonicalize', () => {
  it('sorts keys, drops null/undefined, treats primitive arrays as sets except columns', () => {
    expect(canonicalize({ b: 1, a: null, c: undefined, filters: { osTypes: ['macos', 'windows', 'macos'] }, columns: ['z', 'a'] }))
      .toEqual({ b: 1, columns: ['z', 'a'], filters: { osTypes: ['macos', 'windows'] } });
    expect(JSON.stringify(canonicalize({ b: 1, a: 2 }))).toBe('{"a":2,"b":1}');
  });

  it('drops the client-generated id of filterConditions but keeps their order', () => {
    expect(canonicalize({ filterConditions: [{ id: 'x', field: 'b' }, { id: 'y', field: 'a' }] }, ''))
      .toEqual({ filterConditions: [{ field: 'b' }, { field: 'a' }] });
  });
});

describe('Combine group key (Review Focus #1)', () => {
  it('groups builder twins: id, key order, day case, time padding, recipients and template toggles differ', () => {
    const twin = {
      saveTemplate: true,
      templateName: 'My weekly',
      emailRecipients: ['someone-else@msp.test'],
      schedule: { day: 'Monday', time: '8:00' },
      exportFormats: ['pdf'],
      chartType: 'table',
      aggregation: { type: 'count' },
      groupBy: '',
      filterConditions: [{ value: 'critical', operator: 'is', field: 'severity', logic: 'and', id: 'filter-9z8y' }],
      columns: ['severity', 'title', 'createdAt'],
      dataSource: 'alerts',
      builderType: 'template',
      legacyFilters: null,
    };
    expect(keyOf(twin)).toBe(keyOf(builderConfig));
    expect(keyOf(builderConfig)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('treats an explicit per-type default as equal to leaving it out', () => {
    const posture = { schedule: { time: '07:00', day: 'friday' } };
    expect(keyOf({ ...posture, windowDays: 30, includeCis: true }, 'security_compliance_posture'))
      .toBe(keyOf(posture, 'security_compliance_posture'));
  });

  it('separates a different column order, filter value, fire time, cadence, format or type', () => {
    const base = keyOf(builderConfig);
    const other = keyOf(builderConfig, 'executive_summary');
    expect(keyOf({ ...builderConfig, columns: ['title', 'severity', 'createdAt'] }, 'executive_summary')).not.toBe(other);
    expect(keyOf({ ...builderConfig, filterConditions: [{ ...builderConfig.filterConditions[0], value: 'high' }] }, 'executive_summary')).not.toBe(other);
    expect(keyOf({ ...builderConfig, schedule: { time: '09:00', day: 'monday' } })).not.toBe(base);
    expect(keyOf({ ...builderConfig, schedule: { time: '08:00', day: 'tuesday' } })).not.toBe(base);
    expect(keyOf(builderConfig, 'alert_summary', 'daily')).not.toBe(base);
    expect(keyOf(builderConfig, 'alert_summary', 'weekly', 'csv')).not.toBe(base);
    expect(keyOf(builderConfig, 'device_inventory')).not.toBe(base);
  });

  it('ignores the day of a daily report and the date of a weekly one', () => {
    expect(keyOf({ ...builderConfig, schedule: { time: '08:00', day: 'friday' } }, 'alert_summary', 'daily'))
      .toBe(keyOf(builderConfig, 'alert_summary', 'daily'));
    expect(keyOf({ ...builderConfig, schedule: { time: '08:00', day: 'monday', date: '20' } }))
      .toBe(keyOf(builderConfig));
  });
});

describe("a report's own filter in the key", () => {
  const rule = (field: string, operator: string, value: unknown) => ({ field, operator, value });
  const severe = { operator: 'AND', conditions: [rule('severity', 'in', ['critical', 'high'])] };
  const selection = { version: 1, filter: severe, columns: ['severity', 'title'] };

  it('two reports with the same selection share a key', () => {
    const reordered = {
      columns: ['severity', 'title'],
      filter: { conditions: [{ value: ['high', 'critical'], operator: 'in', field: 'severity' }], operator: 'AND' },
      version: 1,
    };
    expect(keyOf({ selection: reordered })).toBe(keyOf({ selection }));
  });

  it('compares a selection as it runs: one instant written two ways, and a value that is not read', () => {
    const since = (value: string) => ({ selection: { version: 1, filter: { operator: 'AND', conditions: [rule('triggeredAt', 'after', value)] } } });
    expect(keyOf(since('2026-09-01T02:00:00+02:00'))).toBe(keyOf(since('2026-09-01')));
    expect(keyOf(since('2026-09-02'))).not.toBe(keyOf(since('2026-09-01')));
    const open = (value: string) => ({ selection: { version: 1, filter: { operator: 'AND', conditions: [rule('resolvedAt', 'isNull', value)] } } });
    expect(keyOf(open('left over'))).toBe(keyOf(open('')));
  });

  it('another filter or another column order splits the group', () => {
    const base = keyOf({ selection });
    expect(keyOf({})).not.toBe(base);
    expect(keyOf({ selection: { ...selection, columns: ['title', 'severity'] } })).not.toBe(base);
    expect(keyOf({ selection: { version: 1, filter: severe } })).not.toBe(base);
    expect(keyOf({ selection: { version: 1, columns: ['severity', 'title'] } })).not.toBe(base);
    const two = (operator: string) => ({ operator, conditions: [...severe.conditions, rule('title', 'contains', 'disk')] });
    expect(keyOf({ selection: { ...selection, filter: two('OR') } })).not.toBe(keyOf({ selection: { ...selection, filter: two('AND') } }));
    expect(keyOf({ selection: { ...selection, filter: { operator: 'AND', conditions: [rule('severity', 'in', ['critical'])] } } })).not.toBe(base);
  });

  it.each(REPORT_SELECTION_TYPES)('the dead builder keys do not split a group: %s', (type) => {
    const { schedule } = builderConfig;
    expect(keyOf({ ...builderConfig, legacyFilters: { severity: ['critical'] } }, type)).toBe(keyOf({ builderType: 'template', schedule }, type));
    // Keys that the report reads still count.
    expect(keyOf({ schedule, filters: { severity: ['critical'] } }, type)).not.toBe(keyOf({ schedule }, type));
    expect(keyOf({ schedule, dateRange: { preset: 'last_7_days' } }, type)).not.toBe(keyOf({ schedule }, type));
  });

  it.each(['columns', 'filterConditions', 'groupBy', 'aggregation', 'chartType', 'dataSource', 'exportFormats', 'legacyFilters'])(
    'they still count for every other type: %s',
    (key) => {
      const config: Record<string, unknown> = { ...builderConfig, groupBy: 'site', legacyFilters: { severity: ['critical'] } };
      const { [key]: _without, ...rest } = config;
      for (const type of ['executive_summary', 'backup_status', 'hardware_lifecycle', 'security_compliance_posture'] as const) {
        expect(keyOf(rest, type), type).not.toBe(keyOf(config, type));
      }
    },
  );

  it('the dead keys stay in the config of the series', () => {
    expect(seriesConfigFrom({ ...builderConfig, selection })).toMatchObject({
      columns: builderConfig.columns, filterConditions: builderConfig.filterConditions, dataSource: 'alerts', selection,
    });
  });

  it('a selection that cannot be read does not normalize, on any type', () => {
    for (const damaged of [null, {}, 'x', { version: 2, columns: ['title'] }, { version: 1, columns: ['nope'] }, { version: 1, filter: { operator: 'AND', conditions: [] } }]) {
      expect(normalizeCombineConfig('alert_summary', 'weekly', { selection: damaged }), JSON.stringify(damaged)).toBeNull();
    }
    expect(normalizeCombineConfig('executive_summary', 'weekly', { selection })).toBeNull();
  });

  it('never makes a key that a server from before this version made', () => {
    // Version 1, written out: the canonical form of this config is the same in both.
    const config = { schedule: { time: '08:00', day: 'monday' } };
    for (const type of ['alert_summary', 'executive_summary'] as const) {
      const { canonical } = normalizeCombineConfig(type, 'weekly', config)!;
      const old = createHash('sha256')
        .update(JSON.stringify({ v: 1, type, format: 'pdf', schedule: 'weekly', config: canonical }))
        .digest('hex');
      expect(keyOf(config, type), type).not.toBe(old);
    }
  });
});

describe('normalizeCombineConfig', () => {
  it('normalizes, de-duplicates and sorts emailRecipients', () => {
    // No surrounding whitespace in stored values: the config schema's email
    // regex (reportConfigSchemas.ts) already refuses it.
    expect(normalizeCombineConfig('alert_summary', 'weekly', { emailRecipients: ['B@msp.test', 'b@msp.test', 'a@msp.test'] })?.emailRecipients)
      .toEqual(['a@msp.test', 'b@msp.test']);
    expect(normalizeEmail('  Ops@MSP.test ')).toBe('ops@msp.test');
  });

  it('returns null for a config its type schema rejects, or a non-object', () => {
    expect(normalizeCombineConfig('alert_summary', 'weekly', { schedule: { time: 'nope' } })).toBeNull();
    expect(normalizeCombineConfig('alert_summary', 'weekly', null)).toBeNull();
    expect(normalizeCombineConfig('alert_summary', 'weekly', ['x'])).toBeNull();
  });
});

describe('seriesConfigFrom', () => {
  it('keeps the stored config minus the ignored keys (no defaults added)', () => {
    expect(seriesConfigFrom(builderConfig)).toEqual({
      builderType: 'template', dataSource: 'alerts', columns: ['severity', 'title', 'createdAt'],
      filterConditions: builderConfig.filterConditions, groupBy: '', aggregation: { type: 'count' },
      chartType: 'table', schedule: builderConfig.schedule, exportFormats: ['pdf'],
    });
  });
});
