/**
 * What Combine offered before a report could hold its own filter, it still
 * offers, with the same series config: Combine replaces several customers'
 * reports with one. Stored configs as the builder and the API write them, for
 * every type a series takes. The one exception, a report that holds a rule
 * nobody ever applied, is in combinePlan.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { REPORT_TYPES, type ReportType } from '@breeze/shared';
import { groupCombineRows, planGroupAdoption, type CombineSourceRow } from './combinePlan';
import { assertSeriesTypeSupported } from './validation';

const FIVE_TYPES: readonly ReportType[] = ['device_inventory', 'software_inventory', 'alert_summary', 'compliance', 'performance'];
const SERIES_TYPES = REPORT_TYPES.filter((type) => {
  try {
    assertSeriesTypeSupported(type);
    return true;
  } catch {
    return false;
  }
});
const PARTNER_GROUP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function row(n: number, type: ReportType, config: unknown): CombineSourceRow {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    orgId: `org-${n}`,
    orgName: `Org ${n}`,
    name: 'Weekly report',
    type,
    format: 'pdf',
    schedule: 'weekly',
    config,
    lastGeneratedAt: null,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    // Row 2 is the newest edit, so the series takes its config.
    updatedAt: new Date(`2026-09-0${n}T00:00:00Z`),
    portalSelfService: false,
    sourceAiAgentScheduleId: null,
    partnerId: null,
    executionScopeVersion: 1,
    executionScopeKind: 'unrestricted',
    executionScopeSiteIds: null,
    executionScopeUserId: '44444444-4444-4444-8444-444444444444',
    executionScopeFingerprint: 'f'.repeat(64),
    executionScopeCapturedAt: new Date('2026-09-01T00:00:00Z'),
    executionScopePrincipalKind: 'user',
    seriesId: null,
    detachedFromSeriesId: null,
    archivedAt: null,
  };
}

/** The series config Combine makes of the two reports; null when it does not offer them. */
function combined(type: ReportType, first: unknown, second: unknown): unknown {
  const groups = groupCombineRows([row(1, type, first), row(2, type, second)], { partnerGroupIds: new Set([PARTNER_GROUP]) });
  if (groups.length === 0) return null;
  expect(groups).toHaveLength(1);
  return planGroupAdoption(groups[0]!, new Set()).seriesConfig;
}

const schedule = { time: '08:00', day: 'monday', date: '1' };
/** What the builder stores when nobody chooses a filter. */
const builder = {
  builderType: 'template',
  dataSource: { type: 'alerts', platform: 'all', severity: 'all', status: 'all', timeRange: '30d' },
  columns: ['severity', 'title', 'createdAt'],
  filterConditions: [{ id: 'filter-1a2b', logic: 'and', field: 'severity', operator: 'is', value: '' }],
  groupBy: '',
  aggregation: { type: 'count' },
  chartType: 'table',
  schedule,
  exportFormats: ['pdf'],
  legacyFilters: {},
};

/** [name, the older report, the newer report, the series config] */
const CASES: [string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>][] = [
  ['an empty config', {}, {}, {}],
  ['a report of the API', { schedule }, { schedule: { day: 'Monday', time: '8:00' } }, { schedule: { day: 'Monday', time: '8:00' } }],
  [
    'the builder\'s config, saved twice',
    { ...builder, emailRecipients: ['a@msp.test'], saveTemplate: false },
    {
      ...builder,
      filterConditions: [{ id: 'filter-9z8y', logic: 'and', field: 'severity', operator: 'is', value: '' }],
      emailRecipients: ['b@msp.test'], saveTemplate: true, templateName: 'My weekly',
    },
    { ...builder, filterConditions: [{ id: 'filter-9z8y', logic: 'and', field: 'severity', operator: 'is', value: '' }] },
  ],
  [
    'a data source stored as a text',
    { dataSource: 'alerts', columns: ['severity', 'title'], schedule },
    { dataSource: 'alerts', columns: ['severity', 'title'], schedule },
    { dataSource: 'alerts', columns: ['severity', 'title'], schedule },
  ],
  [
    'fixed filters and a period',
    { filters: { osTypes: ['windows', 'macos'], severity: ['high', 'critical'] }, dateRange: { preset: 'last_30_days' }, schedule },
    { filters: { osTypes: ['macos', 'windows'], severity: ['critical', 'high'] }, dateRange: { preset: 'last_30_days' }, schedule },
    { filters: { osTypes: ['macos', 'windows'], severity: ['critical', 'high'] }, dateRange: { preset: 'last_30_days' }, schedule },
  ],
  [
    'old filters that the report applies',
    { filters: { severity: ['critical'] }, legacyFilters: { severity: ['critical'] }, schedule },
    { filters: { severity: ['critical'] }, legacyFilters: { severity: ['critical'] }, schedule },
    { filters: { severity: ['critical'] }, legacyFilters: { severity: ['critical'] }, schedule },
  ],
  [
    'a device group of the whole partner',
    { filters: { groupIds: [PARTNER_GROUP] }, schedule },
    { filters: { groupIds: [PARTNER_GROUP] }, schedule },
    { filters: { groupIds: [PARTNER_GROUP] }, schedule },
  ],
];

describe('what could be combined still can, with the same series config', () => {
  it('covers the five types and every other type a series takes', () => {
    expect(SERIES_TYPES).toEqual(expect.arrayContaining([...FIVE_TYPES]));
    expect(SERIES_TYPES.length).toBeGreaterThan(FIVE_TYPES.length);
  });

  describe.each(SERIES_TYPES)('%s', (type) => {
    it.each(CASES)('%s', (_name, first, second, series) => {
      expect(combined(type, first, second)).toEqual(series);
    });
  });

  it.each(SERIES_TYPES.filter((type) => !FIVE_TYPES.includes(type)))('%s: old builder rules decide nothing', (type) => {
    const ruled = {
      ...builder,
      filterConditions: [{ id: 'filter-1', logic: 'and', field: 'severity', operator: 'is', value: 'critical' }],
      legacyFilters: { severity: ['critical'] },
    };
    expect(combined(type, ruled, ruled)).toEqual(ruled);
  });

  it.each(SERIES_TYPES)('%s: another period, fixed filter or time stays apart', (type) => {
    expect(combined(type, { dateRange: { preset: 'last_30_days' } }, { dateRange: { preset: 'last_7_days' } })).toBeNull();
    expect(combined(type, { filters: { severity: ['critical'] } }, { filters: { severity: ['high'] } })).toBeNull();
    expect(combined(type, { schedule }, { schedule: { ...schedule, time: '09:00' } })).toBeNull();
  });
});
