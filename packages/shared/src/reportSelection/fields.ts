import type { FilterFieldType, FilterOperator } from '../types/filters';
import type { ReportRowField, ReportSelectionType } from './types';

/**
 * The columns of each report's rows, and what a filter may ask of them.
 *
 * Stored filters and column lists name these keys: a key may be added, never
 * renamed or removed. The same holds for the operators of a field.
 *
 * Not offered on purpose: `matches` (no regular expressions), `between` on a
 * number (the value editor draws dates for it) and `equals` on a date or an
 * instant (an instant almost never matches one).
 */
const TEXT: readonly FilterOperator[] = [
  'equals', 'notEquals', 'contains', 'notContains', 'startsWith', 'endsWith', 'in', 'notIn',
];
const NUMBER: readonly FilterOperator[] = [
  'equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals',
];
const YES_NO: readonly FilterOperator[] = ['equals', 'notEquals'];
const DATE: readonly FilterOperator[] = ['before', 'after', 'between', 'withinLast', 'notWithinLast'];
const CLOSED_SET: readonly FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn'];
const LIST: readonly FilterOperator[] = ['contains', 'notContains', 'isEmpty', 'isNotEmpty'];
/** Added for a value that can be missing. */
const MISSING: readonly FilterOperator[] = ['isNull', 'isNotNull'];

type Field<K extends string> = ReportRowField & { key: K };

const make = (type: FilterFieldType, base: readonly FilterOperator[]) =>
  <const K extends string>(key: K, label: string, opts: { missing?: true } = {}): Field<K> => ({
    key,
    label,
    type,
    operators: opts.missing ? [...base, ...MISSING] : [...base],
    filterable: true,
  });

const text = make('string', TEXT);
const number = make('number', NUMBER);
const yesNo = make('boolean', YES_NO);
const day = make('date', DATE);
const instant = make('datetime', DATE);
const list = make('array', LIST);
const oneOf = <const K extends string>(
  key: K, label: string, enumValues: readonly string[], opts: { missing?: true } = {},
): Field<K> => ({ ...make('enum', CLOSED_SET)(key, label, opts), enumValues: [...enumValues] });
const columnOnly = <const K extends string>(key: K, label: string): Field<K> =>
  ({ key, label, type: 'string', operators: [], filterable: false });

const OS_TYPES = ['windows', 'macos', 'linux'];
const DEVICE_STATUSES = ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'];
const ALERT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const ALERT_STATUSES = ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'];

const missing = { missing: true } as const;

const ROW_FIELDS = {
  // A hand-entered asset has a name, a status, a creation date and perhaps a
  // serial number; every other field of its row is missing.
  device_inventory: [
    // Choosing devices is the job of the report's device scope, not of its filter.
    columnOnly('deviceId', 'Device ID'),
    text('hostname', 'Hostname'),
    text('displayName', 'Display name', missing),
    oneOf('osType', 'OS', OS_TYPES, missing),
    text('osVersion', 'OS version', missing),
    text('agentVersion', 'Agent version', missing),
    // `unknown` is the status the report gives a hand-entered asset.
    oneOf('status', 'Status', [...DEVICE_STATUSES, 'unknown']),
    instant('lastSeenAt', 'Last seen', missing),
    instant('enrolledAt', 'Enrolled'),
    text('cpuModel', 'CPU model', missing),
    number('ramTotalMb', 'RAM (MB)', missing),
    number('diskTotalGb', 'Disk size (GB)', missing),
    text('serialNumber', 'Serial number', missing),
    text('productSku', 'Product number', missing),
  ],
  software_inventory: [
    text('softwareName', 'Software'),
    text('version', 'Version', missing),
    text('publisher', 'Publisher', missing),
    day('installDate', 'Installed', missing),
    text('deviceHostname', 'Device'),
  ],
  alert_summary: [
    text('title', 'Title'),
    oneOf('severity', 'Severity', ALERT_SEVERITIES),
    oneOf('status', 'Status', ALERT_STATUSES),
    instant('triggeredAt', 'Triggered'),
    instant('acknowledgedAt', 'Acknowledged', missing),
    instant('resolvedAt', 'Resolved', missing),
    text('deviceHostname', 'Device', missing),
    text('ruleName', 'Rule', missing),
  ],
  compliance: [
    text('hostname', 'Hostname'),
    oneOf('osType', 'OS', OS_TYPES),
    text('osVersion', 'OS version'),
    text('agentVersion', 'Agent version'),
    oneOf('status', 'Status', DEVICE_STATUSES),
    instant('lastSeenAt', 'Last seen', missing),
    yesNo('isCompliant', 'Compliant'),
    list('issues', 'Issues'),
  ],
  performance: [
    text('hostname', 'Hostname'),
    number('avgCpu', 'Average CPU (%)'),
    number('maxCpu', 'Highest CPU (%)'),
    number('avgRam', 'Average RAM (%)'),
    number('maxRam', 'Highest RAM (%)'),
    number('avgDisk', 'Average disk (%)'),
    number('maxDisk', 'Highest disk (%)'),
  ],
} satisfies Record<ReportSelectionType, ReportRowField[]>;

/** The column keys of one report type. */
export type ReportRowFieldKey<T extends ReportSelectionType> = (typeof ROW_FIELDS)[T][number]['key'];

/** Every column of each type, in the order of the generator's row. */
export const REPORT_ROW_FIELDS: Readonly<Record<ReportSelectionType, readonly ReportRowField[]>> = ROW_FIELDS;
