/**
 * One table of report filters, the rows they are asked of and the rows that
 * must match. It is the definition of what a report filter means, read by the
 * API's evaluator, by the Devices list's SQL on a real Postgres and by the
 * web's filter bar, so the three cannot drift apart (#15370).
 *
 * Test data only: not in the root barrel.
 */
import type { FilterCondition, FilterConditionGroup, FilterOperator, FilterValue } from '../types/filters';
import type { ReportSelectionType } from '../reportSelection/types';

/** The `now` to use where none is given by the reader's clock. */
export const REPORT_FILTER_CASE_NOW = '2026-03-31T12:00:00.000Z';

export interface ReportFilterCaseRow {
  /** Names the row in `ReportFilterCase.expect`; unique within its type. */
  key: string;
  /** Every column of the type. An instant is a `Date`, a day is `YYYY-MM-DD`, a missing value is null. */
  row: Record<string, unknown>;
}

export interface ReportFilterCase {
  name: string;
  type: ReportSelectionType;
  filter: FilterConditionGroup;
  /** The keys of the rows that match, in the order of the rows. */
  expect: readonly string[];
  /** False: the Devices list's SQL has no such meaning (the operators of `issues`), so only the evaluator reads the case. */
  sql: boolean;
}

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const DAY = 24 * HOUR;

/**
 * The rows of a type. Windows ("within the last 7 days") are asked of rows that
 * stand at a distance from `now`, one second beside the edge, so the table
 * holds for any `now`: SQL reads its own clock. Every other date is fixed.
 */
export function reportFilterCaseRows(type: ReportSelectionType, now: Date): ReportFilterCaseRow[] {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const at = (iso: string) => new Date(iso);
  const dayAgo = (days: number) => ago(days * DAY).toISOString().slice(0, 10);

  switch (type) {
    case 'device_inventory': {
      const device = (key: string, row: Record<string, unknown>): ReportFilterCaseRow => ({ key, row: { deviceId: `device-${key}`, ...row } });
      return [
        device('server', {
          hostname: 'SRV-DC01', displayName: 'Domain Controller', osType: 'windows', osVersion: '10.0.20348', agentVersion: '0.133.0',
          status: 'online', lastSeenAt: ago(HOUR), enrolledAt: at('2026-01-15T08:30:00Z'), cpuModel: 'Xeon Silver 4310',
          ramTotalMb: 65536, diskTotalGb: 960, serialNumber: 'SN-1001', productSku: 'P1%',
        }),
        device('percent', {
          hostname: 'mac_10%', displayName: null, osType: 'macos', osVersion: '14.5', agentVersion: '0.133.0',
          status: 'offline', lastSeenAt: ago(7 * DAY + SECOND), enrolledAt: at('2026-03-01T00:00:00Z'), cpuModel: 'M3',
          ramTotalMb: 16384, diskTotalGb: 494, serialNumber: 'SN-1002', productSku: null,
        }),
        device('wildcard', {
          hostname: 'macX100', displayName: 'École 東京', osType: 'macos', osVersion: '14.6', agentVersion: '0.132.1',
          status: 'online', lastSeenAt: ago(7 * DAY - SECOND), enrolledAt: at('2026-02-28T23:59:59Z'), cpuModel: null,
          ramTotalMb: 8192, diskTotalGb: 494, serialNumber: null, productSku: 'P2',
        }),
        device('backslash', {
          hostname: 'lab\\build', displayName: 'Сервер сборки', osType: 'linux', osVersion: '24.04', agentVersion: '0.133.0',
          status: 'maintenance', lastSeenAt: ago(100 * DAY), enrolledAt: at('2026-03-01T00:00:01Z'), cpuModel: 'EPYC 9354',
          ramTotalMb: 0, diskTotalGb: null, serialNumber: 'sn-1001', productSku: null,
        }),
        // A hand-entered asset: no agent, so most of its row is missing.
        {
          key: 'asset',
          row: {
            deviceId: null, hostname: 'Label printer', displayName: 'Label printer', osType: null, osVersion: null, agentVersion: null,
            status: 'unknown', lastSeenAt: null, enrolledAt: at('2025-06-30T12:00:00Z'), cpuModel: null,
            ramTotalMb: null, diskTotalGb: null, serialNumber: 'LP-7', productSku: null,
          },
        },
      ];
    }
    case 'software_inventory':
      return [
        { key: 'old', row: { softwareName: 'Editor', version: '1.10', publisher: 'Example Soft', installDate: '2024-02-29', deviceHostname: 'pc-1' } },
        { key: 'edge', row: { softwareName: 'Browser', version: '1.9', publisher: null, installDate: '2024-03-31', deviceHostname: 'pc-1' } },
        { key: 'week', row: { softwareName: 'Reader', version: null, publisher: 'example soft', installDate: dayAgo(6), deviceHostname: 'pc-2' } },
        { key: 'before', row: { softwareName: 'Viewer', version: '3', publisher: 'Other', installDate: dayAgo(8), deviceHostname: 'pc-2' } },
        { key: 'unknown', row: { softwareName: 'Tool', version: '3', publisher: 'Other', installDate: null, deviceHostname: 'pc-3' } },
      ];
    case 'alert_summary': {
      const alert = (key: string, severity: string, status: string, triggeredAt: Date, resolvedAt: Date | null, deviceHostname: string | null) =>
        ({ key, row: { title: `Alert ${key}`, severity, status, triggeredAt, acknowledgedAt: null, resolvedAt, deviceHostname, ruleName: null } });
      return [
        alert('critical', 'critical', 'active', ago(HOUR), null, 'pc-1'),
        alert('high', 'high', 'resolved', ago(10 * DAY), at('2026-02-01T10:00:00Z'), 'pc-1'),
        alert('low', 'low', 'active', ago(10 * DAY), null, 'pc-2'),
        alert('site', 'critical', 'resolved', ago(100 * DAY), at('2026-02-01T10:00:01Z'), null),
      ];
    }
    case 'compliance': {
      const device = (key: string, status: string, lastSeenAt: Date | null, isCompliant: boolean, issues: string[]) =>
        ({ key, row: { hostname: key, osType: 'windows', osVersion: '10', agentVersion: '1', status, lastSeenAt, isCompliant, issues } });
      return [
        device('fine', 'online', ago(HOUR), true, []),
        device('off', 'offline', ago(HOUR), true, ['Device offline']),
        device('gone', 'offline', ago(30 * DAY), false, ['Device offline', 'Not seen in 7+ days']),
        device('never', 'pending', null, false, []),
      ];
    }
    case 'performance': {
      const device = (key: string, avgCpu: number, maxCpu: number) =>
        ({ key, row: { hostname: key, avgCpu, maxCpu, avgRam: 50, maxRam: 60, avgDisk: 70, maxDisk: 80 } });
      return [device('idle', 0, 12.5), device('busy', 90, 100), device('loaded', 90.1, 100)];
    }
  }
}

const is = (field: string, operator: FilterOperator, value: FilterValue = ''): FilterCondition => ({ field, operator, value });
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });

type Asked = [name: string, filter: FilterCondition | FilterConditionGroup, expected: string[]];
const cases = (type: ReportSelectionType, asked: Asked[], sql = true): ReportFilterCase[] =>
  asked.map(([name, filter, expected]) => ({
    name, type, filter: 'conditions' in filter ? filter : and(filter), expect: expected, sql,
  }));

export const REPORT_FILTER_CASES: readonly ReportFilterCase[] = [
  ...cases('device_inventory', [
    ['text equals counts upper and lower case', is('serialNumber', 'equals', 'SN-1001'), ['server']],
    ['text notEquals leaves out a missing value', is('serialNumber', 'notEquals', 'SN-1001'), ['percent', 'backslash', 'asset']],
    ['text contains ignores case', is('hostname', 'contains', 'srv-dc'), ['server']],
    ['text notContains leaves out a missing value', is('displayName', 'notContains', 'DOMAIN'), ['wildcard', 'backslash', 'asset']],
    ['text startsWith ignores case', is('hostname', 'startsWith', 'MAC'), ['percent', 'wildcard']],
    ['text endsWith ignores case', is('hostname', 'endsWith', 'BUILD'), ['backslash']],
    ['text in counts upper and lower case', is('serialNumber', 'in', ['sn-1001', 'LP-7', 'lp-8']), ['backslash', 'asset']],
    ['text notIn leaves out a missing value', is('serialNumber', 'notIn', ['SN-1001', 'SN-1002']), ['backslash', 'asset']],
    ['text isNull', is('displayName', 'isNull'), ['percent']],
    ['text isNotNull', is('displayName', 'isNotNull'), ['server', 'wildcard', 'backslash', 'asset']],
    ['a percent sign is a plain character', is('hostname', 'contains', '0%'), ['percent']],
    ['a percent sign at the end is a plain character', is('productSku', 'startsWith', 'p1%'), ['server']],
    ['an underscore is a plain character', is('hostname', 'startsWith', 'mac_'), ['percent']],
    ['a backslash is a plain character', is('hostname', 'contains', 'b\\B'), ['backslash']],
    ['a backslash at the end is a plain character', is('hostname', 'startsWith', 'LAB\\'), ['backslash']],
    ['letters with accents ignore case', is('displayName', 'contains', 'éCOLE'), ['wildcard']],
    ['Cyrillic letters ignore case', is('displayName', 'startsWith', 'СЕРВЕР'), ['backslash']],
    ['letters without case', is('displayName', 'endsWith', '東京'), ['wildcard']],
    ['closed set equals', is('osType', 'equals', 'macos'), ['percent', 'wildcard']],
    ['closed set notEquals leaves out a missing value', is('osType', 'notEquals', 'macos'), ['server', 'backslash']],
    ['closed set in', is('osType', 'in', ['windows', 'linux']), ['server', 'backslash']],
    ['closed set notIn leaves out a missing value', is('osType', 'notIn', ['windows', 'linux']), ['percent', 'wildcard']],
    ['closed set isNull', is('osType', 'isNull'), ['asset']],
    ['closed set isNotNull', is('osType', 'isNotNull'), ['server', 'percent', 'wildcard', 'backslash']],
    ['number equals', is('diskTotalGb', 'equals', 494), ['percent', 'wildcard']],
    ['number equals zero is not a missing value', is('ramTotalMb', 'equals', 0), ['backslash']],
    ['number notEquals leaves out a missing value', is('diskTotalGb', 'notEquals', 494), ['server']],
    ['number greaterThan', is('ramTotalMb', 'greaterThan', 16384), ['server']],
    ['number greaterThanOrEquals', is('ramTotalMb', 'greaterThanOrEquals', 16384), ['server', 'percent']],
    ['number lessThan leaves out a missing value', is('ramTotalMb', 'lessThan', 8192), ['backslash']],
    ['number lessThanOrEquals leaves out a missing value', is('ramTotalMb', 'lessThanOrEquals', 8192), ['wildcard', 'backslash']],
    ['number isNull', is('diskTotalGb', 'isNull'), ['backslash', 'asset']],
    ['number isNotNull', is('ramTotalMb', 'isNotNull'), ['server', 'percent', 'wildcard', 'backslash']],
    ['instant before is strict', is('enrolledAt', 'before', '2026-03-01T00:00:00.000Z'), ['server', 'wildcard', 'asset']],
    ['instant after is strict', is('enrolledAt', 'after', '2026-03-01T00:00:00.000Z'), ['backslash']],
    ['instant between includes both ends', is('enrolledAt', 'between', { from: '2026-02-28T23:59:59.000Z', to: '2026-03-01T00:00:00.000Z' }), ['percent', 'wildcard']],
    ['instant withinLast days', is('lastSeenAt', 'withinLast', { amount: 7, unit: 'days' }), ['server', 'wildcard']],
    ['instant notWithinLast leaves out a missing value', is('lastSeenAt', 'notWithinLast', { amount: 7, unit: 'days' }), ['percent', 'backslash']],
    ['instant withinLast weeks', is('lastSeenAt', 'withinLast', { amount: 1, unit: 'weeks' }), ['server', 'wildcard']],
    ['instant withinLast hours', is('lastSeenAt', 'withinLast', { amount: 168, unit: 'hours' }), ['server', 'wildcard']],
    ['instant withinLast minutes', is('lastSeenAt', 'withinLast', { amount: 90, unit: 'minutes' }), ['server']],
    ['instant withinLast months', is('lastSeenAt', 'withinLast', { amount: 1, unit: 'months' }), ['server', 'percent', 'wildcard']],
    ['instant isNull', is('lastSeenAt', 'isNull'), ['asset']],
    ['instant isNotNull', is('lastSeenAt', 'isNotNull'), ['server', 'percent', 'wildcard', 'backslash']],
  ]),
  ...cases('software_inventory', [
    ['date before is strict', is('installDate', 'before', '2024-03-31'), ['old']],
    ['date after is strict', is('installDate', 'after', '2024-02-29'), ['edge', 'week', 'before']],
    ['date between includes both ends', is('installDate', 'between', { from: '2024-02-29', to: '2024-03-31' }), ['old', 'edge']],
    ['date withinLast', is('installDate', 'withinLast', { amount: 7, unit: 'days' }), ['week']],
    ['date notWithinLast leaves out a missing value', is('installDate', 'notWithinLast', { amount: 7, unit: 'days' }), ['old', 'edge', 'before']],
    ['date isNull', is('installDate', 'isNull'), ['unknown']],
    ['date isNotNull', is('installDate', 'isNotNull'), ['old', 'edge', 'week', 'before']],
    ['a version is a text, not a number', is('version', 'startsWith', '1.1'), ['old']],
  ]),
  ...cases('alert_summary', [
    ['instant isNull on a date that never came', is('resolvedAt', 'isNull'), ['critical', 'low']],
    ['instant before leaves out a missing value', is('resolvedAt', 'before', '2026-02-01T10:00:01.000Z'), ['high']],
    ['AND', and(is('severity', 'equals', 'critical'), is('status', 'equals', 'active')), ['critical']],
    ['OR', or(is('severity', 'equals', 'low'), is('status', 'equals', 'resolved')), ['high', 'low', 'site']],
    ['OR inside AND', and(is('status', 'equals', 'active'), or(is('severity', 'equals', 'critical'), is('severity', 'equals', 'high'))), ['critical']],
    ['AND inside OR', or(is('severity', 'equals', 'low'), and(is('severity', 'equals', 'critical'), is('status', 'equals', 'resolved'))), ['low', 'site']],
    ['AND inside OR inside AND', and(
      is('triggeredAt', 'withinLast', { amount: 30, unit: 'days' }),
      or(is('severity', 'equals', 'low'), and(is('severity', 'in', ['critical', 'high']), is('status', 'equals', 'resolved'))),
    ), ['high', 'low']],
    ['OR of a missing value and a text', or(is('deviceHostname', 'isNull'), is('deviceHostname', 'equals', 'pc-2')), ['low', 'site']],
    ['a filter that matches nothing', and(is('severity', 'equals', 'info')), []],
  ]),
  ...cases('compliance', [
    ['yes/no equals true', is('isCompliant', 'equals', true), ['fine', 'off']],
    ['yes/no equals false', is('isCompliant', 'equals', false), ['gone', 'never']],
    ['yes/no notEquals', is('isCompliant', 'notEquals', true), ['gone', 'never']],
  ]),
  ...cases('compliance', [
    ['list contains reads each entry, as a part and without case', is('issues', 'contains', 'OFFLINE'), ['off', 'gone']],
    ['list contains does not read across two entries', is('issues', 'contains', 'offline, not'), []],
    ['list contains reads every entry, not only the first', is('issues', 'contains', 'not seen'), ['gone']],
    ['list notContains takes an empty list', is('issues', 'notContains', 'not seen'), ['fine', 'off', 'never']],
    ['list isEmpty', is('issues', 'isEmpty'), ['fine', 'never']],
    ['list isNotEmpty', is('issues', 'isNotEmpty'), ['off', 'gone']],
  ], false),
  ...cases('performance', [
    ['a decimal number', is('avgCpu', 'greaterThan', 90), ['loaded']],
    ['two numbers of one row', and(is('avgCpu', 'lessThan', 50), is('maxCpu', 'lessThanOrEquals', 12.5)), ['idle']],
  ]),
];

/**
 * The exact first instant of a window, `now` minus the time: `withinLast`
 * takes `start` and every later instant, `notWithinLast` every earlier one.
 * In SQL: `timestamp now - interval 'amount unit'`.
 */
export interface ReportFilterWindowCase {
  name: string;
  now: string;
  amount: number;
  unit: Extract<FilterValue, { amount: number }>['unit'];
  start: string;
}

export const REPORT_FILTER_WINDOW_CASES: readonly ReportFilterWindowCase[] = [
  { name: 'minutes', now: '2026-03-31T00:30:00.000Z', amount: 90, unit: 'minutes', start: '2026-03-30T23:00:00.000Z' },
  { name: 'hours', now: '2026-03-31T12:00:00.000Z', amount: 36, unit: 'hours', start: '2026-03-30T00:00:00.000Z' },
  { name: 'days', now: '2026-03-31T12:00:00.000Z', amount: 7, unit: 'days', start: '2026-03-24T12:00:00.000Z' },
  { name: 'weeks', now: '2026-03-31T12:00:00.000Z', amount: 2, unit: 'weeks', start: '2026-03-17T12:00:00.000Z' },
  { name: 'a month', now: '2026-04-15T12:00:00.000Z', amount: 1, unit: 'months', start: '2026-03-15T12:00:00.000Z' },
  { name: '31 March minus one month', now: '2026-03-31T12:00:00.000Z', amount: 1, unit: 'months', start: '2026-02-28T12:00:00.000Z' },
  { name: '31 March minus one month in a leap year', now: '2028-03-31T12:00:00.000Z', amount: 1, unit: 'months', start: '2028-02-29T12:00:00.000Z' },
  { name: '31 May minus three months', now: '2026-05-31T23:59:59.999Z', amount: 3, unit: 'months', start: '2026-02-28T23:59:59.999Z' },
  { name: 'a leap day minus twelve months', now: '2028-02-29T12:00:00.000Z', amount: 12, unit: 'months', start: '2027-02-28T12:00:00.000Z' },
  { name: 'a leap day minus four years', now: '2028-02-29T12:00:00.000Z', amount: 48, unit: 'months', start: '2024-02-29T12:00:00.000Z' },
  { name: 'the day after a leap day', now: '2028-03-01T12:00:00.000Z', amount: 1, unit: 'days', start: '2028-02-29T12:00:00.000Z' },
  { name: 'months over the turn of a year', now: '2026-01-31T12:00:00.000Z', amount: 2, unit: 'months', start: '2025-11-30T12:00:00.000Z' },
];
