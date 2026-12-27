import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import * as barrel from '../index';
import { REPORT_ROW_FIELDS, type ReportRowFieldKey } from './fields';
import { REPORT_SELECTION_TYPES, isReportSelectionType } from './types';

const all = REPORT_SELECTION_TYPES.flatMap((type) => REPORT_ROW_FIELDS[type].map((field) => ({ type, field })));

describe('REPORT_ROW_FIELDS', () => {
  // Stored filters and column lists name these keys. Add to the snapshot;
  // never remove or rename a key in it, and never remove an operator.
  it('lists the published keys of each type', () => {
    const published = Object.fromEntries(REPORT_SELECTION_TYPES.map((type) => [
      type,
      REPORT_ROW_FIELDS[type].map((f) => `${f.key}: ${f.type}${f.operators.includes('isNull') ? ', can be missing' : ''}`),
    ]));
    expect(published).toEqual({
      device_inventory: [
        'deviceId: string',
        'hostname: string',
        'displayName: string, can be missing',
        'osType: enum, can be missing',
        'osVersion: string, can be missing',
        'agentVersion: string, can be missing',
        'status: enum',
        'lastSeenAt: datetime, can be missing',
        'enrolledAt: datetime',
        'cpuModel: string, can be missing',
        'ramTotalMb: number, can be missing',
        'diskTotalGb: number, can be missing',
        'serialNumber: string, can be missing',
        'productSku: string, can be missing',
      ],
      software_inventory: [
        'softwareName: string',
        'version: string, can be missing',
        'publisher: string, can be missing',
        'installDate: date, can be missing',
        'deviceHostname: string',
      ],
      alert_summary: [
        'title: string',
        'severity: enum',
        'status: enum',
        'triggeredAt: datetime',
        'acknowledgedAt: datetime, can be missing',
        'resolvedAt: datetime, can be missing',
        'deviceHostname: string, can be missing',
        'ruleName: string, can be missing',
      ],
      compliance: [
        'hostname: string',
        'osType: enum',
        'osVersion: string',
        'agentVersion: string',
        'status: enum',
        'lastSeenAt: datetime, can be missing',
        'isCompliant: boolean',
        'issues: array',
      ],
      performance: [
        'hostname: string',
        'avgCpu: number', 'maxCpu: number',
        'avgRam: number', 'maxRam: number',
        'avgDisk: number', 'maxDisk: number',
      ],
    });
  });

  it('offers the published operators of each field type', () => {
    const missing = ['isNull', 'isNotNull'];
    const expected: Record<string, string[]> = {
      string: ['equals', 'notEquals', 'contains', 'notContains', 'startsWith', 'endsWith', 'in', 'notIn'],
      number: ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'],
      boolean: ['equals', 'notEquals'],
      date: ['before', 'after', 'between', 'withinLast', 'notWithinLast'],
      datetime: ['before', 'after', 'between', 'withinLast', 'notWithinLast'],
      enum: ['equals', 'notEquals', 'in', 'notIn'],
      array: ['contains', 'notContains', 'isEmpty', 'isNotEmpty'],
    };
    for (const { type, field } of all.filter((entry) => entry.field.filterable)) {
      expect(field.operators.filter((op) => !missing.includes(op)), `${type}.${field.key}`).toEqual(expected[field.type]);
    }
  });

  it('offers no matches, no between on a number and no equals on an instant', () => {
    expect(all.filter(({ field }) => field.operators.includes('matches'))).toEqual([]);
    expect(all.filter(({ field }) => field.type === 'number' && field.operators.includes('between'))).toEqual([]);
    expect(all.filter(({ field }) => (field.type === 'date' || field.type === 'datetime') && field.operators.includes('equals'))).toEqual([]);
  });

  it('deviceId is a column only', () => {
    expect(all.filter(({ field }) => !field.filterable)).toEqual([
      { type: 'device_inventory', field: { key: 'deviceId', label: 'Device ID', type: 'string', operators: [], filterable: false } },
    ]);
  });

  it('every closed set has values', () => {
    const closed = Object.fromEntries(all.filter(({ field }) => field.type === 'enum').map(({ type, field }) => [`${type}.${field.key}`, field.enumValues]));
    const status = ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'];
    expect(closed).toEqual({
      'device_inventory.osType': ['windows', 'macos', 'linux'],
      'device_inventory.status': [...status, 'unknown'],
      'alert_summary.severity': ['critical', 'high', 'medium', 'low', 'info'],
      'alert_summary.status': ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'],
      'compliance.osType': ['windows', 'macos', 'linux'],
      'compliance.status': status,
    });
    expect(all.filter(({ field }) => field.type !== 'enum' && field.enumValues !== undefined)).toEqual([]);
  });

  it('labels each column as the documents print it', () => {
    expect(REPORT_SELECTION_TYPES.map((type) => REPORT_ROW_FIELDS[type].map((f) => f.label))).toEqual([
      ['Device ID', 'Hostname', 'Display name', 'OS', 'OS version', 'Agent version', 'Status', 'Last seen', 'Enrolled',
        'CPU model', 'RAM (MB)', 'Disk size (GB)', 'Serial number', 'Product number'],
      ['Software', 'Version', 'Publisher', 'Installed', 'Device'],
      ['Title', 'Severity', 'Status', 'Triggered', 'Acknowledged', 'Resolved', 'Device', 'Rule'],
      ['Hostname', 'OS', 'OS version', 'Agent version', 'Status', 'Last seen', 'Compliant', 'Issues'],
      ['Hostname', 'Average CPU (%)', 'Highest CPU (%)', 'Average RAM (%)', 'Highest RAM (%)', 'Average disk (%)', 'Highest disk (%)'],
    ]);
  });

  it('names no field twice, by key or by label', () => {
    for (const type of REPORT_SELECTION_TYPES) {
      const fields = REPORT_ROW_FIELDS[type];
      expect(new Set(fields.map((f) => f.key)).size, type).toBe(fields.length);
      expect(new Set(fields.map((f) => f.label)).size, type).toBe(fields.length);
    }
  });

  it('gives the keys of one type as literal types', () => {
    expectTypeOf<ReportRowFieldKey<'software_inventory'>>()
      .toEqualTypeOf<'softwareName' | 'version' | 'publisher' | 'installDate' | 'deviceHostname'>();
  });
});

describe('the module', () => {
  it('knows the types that take a selection', () => {
    expect(REPORT_SELECTION_TYPES.every(isReportSelectionType)).toBe(true);
    expect(isReportSelectionType('executive_summary')).toBe(false);
    expect(isReportSelectionType('toString')).toBe(false);
  });

  it('is exported by the root barrel', () => {
    expect(barrel).toMatchObject({ REPORT_ROW_FIELDS, REPORT_SELECTION_TYPES, isReportSelectionType });
  });

  it('imports only from this package, and never a database', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sources = readdirSync(here).filter((name) => !name.endsWith('.test.ts'));
    expect(sources).toHaveLength(6);
    for (const name of sources) {
      const specifiers = [...readFileSync(join(here, name), 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
      expect(specifiers.filter((s) => !s.startsWith('.') || /(^|\/)db(\/|$)/.test(s)), name).toEqual([]);
    }
  });
});
