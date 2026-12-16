import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { DEVICE_LIST_SECURITY_STATUS_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({
  db: {},
  runOutsideDbContext: vi.fn(<T>(fn: () => T) => fn()),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
  withDbTransaction: vi.fn(),
}));

import { compileDeviceListProjections } from './compile';
import { securityStatusProjection } from './securityStatus';
import { PROVIDER_IDS, THRESHOLD_CHECKS } from './securityStatusValues';
import { FilterValueError } from '../../filterEngine';
import { parseLocalAdminSummary, parsePasswordPolicySummary, toStatusResponse } from '../../../routes/security/helpers';
import { providerCatalog } from '../../../routes/security/schemas';

const dialect = new PgDialect();
const render = (part: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(part);
const fields = securityStatusProjection.filterFields!;
const compile = (field: string, operator: string, value?: unknown) => render(fields[field]!.compile(operator, value, {})).sql;

/** Every SQL text the projection can put in a statement. */
const statements = (): string[] => [
  render(securityStatusProjection.lateral({})).sql,
  ...Object.values(securityStatusProjection.select).map((value) => render(value).sql),
  ...Object.values(securityStatusProjection.candidateSortKeys!).map((value) => render(value({})).sql),
  ...FILTERS.map(([field, operator, value]) => compile(field, operator, value)),
  render(securityStatusProjection.filterRead!({})).sql,
];

const FILTERS: Array<[string, string, unknown]> = [
  ['securityStatus.status', 'equals', 'protected'], ['securityStatus.status', 'in', ['offline', 'at_risk']],
  ['securityStatus.riskLevel', 'notEquals', 'low'], ['securityStatus.provider', 'in', ['other', 'sophos']],
  ['securityStatus.realTimeProtection', 'isNull', undefined], ['securityStatus.threatsDetected', 'equals', 0],
  ['securityStatus.firewallEnabled', 'equals', true], ['securityStatus.encryptionStatus', 'equals', 'encrypted'],
  ['securityStatus.encryptionMethod', 'equals', 'luks'], ['securityStatus.recoveryKeyEscrowed', 'equals', true],
  ['securityStatus.recoveryKeyEscrowed', 'equals', false], ['securityStatus.passwordPolicyCompliant', 'equals', true],
  ['securityStatus.localAccounts', 'greaterThan', 1], ['securityStatus.adminAccounts', 'lessThan', 1],
];

describe('the securityStatus projection', () => {
  it('reads a report or a key only for the device itself and its organization', () => {
    let reads = 0;
    for (const text of statements()) {
      reads += [...text.matchAll(/"(security_status|device_recovery_keys)" \w+/g)].length;
      for (const [, alias] of text.matchAll(/"security_status" (\w+)/g)) {
        expect(text).toMatch(new RegExp(`${alias}\\.device_id = ("devices"\\."id"|c\\.id) AND ${alias}\\.org_id = ("devices"\\."org_id"|c\\.org_id)`));
      }
      for (const [, alias] of text.matchAll(/"device_recovery_keys" (\w+)/g)) {
        expect(text).toMatch(new RegExp(`(${alias}\\.device_id = "devices"\\."id" AND ${alias}\\.org_id = "devices"\\."org_id"|kc\\.id = ${alias}\\.device_id AND kc\\.org_id = ${alias}\\.org_id)`));
        expect(text).toContain(`${alias}.status = 'active'`);
      }
    }
    // The lateral's two, one per sort key, one per filter that reads its own row, and the one the list filters share.
    const ownRow = FILTERS.filter(([field]) => !LIST_FIELDS.includes(field)).length;
    expect(reads).toBe(2 + DEVICE_LIST_SECURITY_STATUS_SORT_KEYS.length + ownRow + 1);
  });

  it('reads no key material, key id or key detail', () => {
    for (const text of statements()) {
      expect(text).not.toMatch(/encrypted_key|key_fingerprint|protector_id|key_type|volume_mount|\bk\.id\b|\bk\.\*/);
    }
    expect(Object.keys(securityStatusProjection.select).filter((key) => /key/i.test(key))).toEqual(['recoveryKeyEscrowed']);
  });

  it('takes no args', () => {
    const parse = (args: unknown) => securityStatusProjection.argsSchema.safeParse(args).success;
    expect([parse(undefined), parse({})]).toEqual([true, true]);
    expect([parse({ orgId: 'x' }), parse([]), parse('x'), parse(null)]).toEqual([false, false, false, false]);
  });

  it('reads every sort value over the candidates, with a type for class all, never through the lateral', () => {
    expect(securityStatusProjection.sortKeys).toBeUndefined();
    expect(Object.keys(securityStatusProjection.candidateSortKeys!).sort()).toEqual([...DEVICE_LIST_SECURITY_STATUS_SORT_KEYS].sort());
    expect(Object.keys(securityStatusProjection.sortKeyTypes!).sort()).toEqual([...DEVICE_LIST_SECURITY_STATUS_SORT_KEYS].sort());
    for (const value of Object.values(securityStatusProjection.candidateSortKeys!)) {
      expect(render(value({})).sql).toMatch(/^SELECT (c\.id, [\s\S]* AS sort_value\s+FROM list_candidates c|r\.id, [\s\S]* AS sort_value\s+FROM \(SELECT doc\.\*, [\s\S]*\s+FROM \(SELECT c\.id, [\s\S]*\s+FROM list_candidates c)/);
    }
    expect(() => compileDeviceListProjections([{ name: 'securityStatus' }])).not.toThrow();
  });

  it('a row with no agent carries the endpoints\' values of an offline Linux device that never reported', () => {
    const status = toStatusResponse({
      deviceId: 'd', orgId: 'o', deviceName: 'n', os: 'linux', deviceState: 'offline', provider: 'other', providerVersion: null,
      definitionsVersion: null, definitionsDate: null, realTimeProtection: null, threatCount: 0, firewallEnabled: null, encryptionStatus: 'unknown',
      encryptionDetails: null, localAdminSummary: null, passwordPolicySummary: null, gatekeeperEnabled: null, lastScan: null, lastScanType: null,
    });
    const { checks, compliant } = parsePasswordPolicySummary(null);
    const accounts = parseLocalAdminSummary(null);
    expect(securityStatusProjection.empty).toEqual({
      provider: status.provider, providerVersion: null, definitionsVersion: null, definitionsUpdatedAt: null,
      realTimeProtection: status.realTimeProtection, threatsDetected: status.threatsDetected, lastScanAt: status.lastScanAt, lastScanType: null,
      status: status.status, riskLevel: status.riskLevel, gatekeeperEnabled: null, firewallEnabled: status.firewallEnabled,
      encryptionStatus: status.encryptionStatus, encryptionMethod: 'none',
      encryptionVolumes: [{ drive: '/dev/sda1', encrypted: false, method: 'None', status: null, percentEncrypted: null }],
      recoveryKeyEscrowed: false, passwordPolicyCompliant: compliant, passwordPolicyChecks: checks,
      localAccounts: accounts.localAccounts, adminAccounts: accounts.totalAdmins,
    });
    expect(THRESHOLD_CHECKS.map(({ rule, key, required }) => ({ rule, key, required })))
      .toEqual(checks.map(({ rule, key, required }) => ({ rule, key, required })));
    expect(PROVIDER_IDS).toEqual(Object.keys(providerCatalog));
  });
});

/** The fields whose value is read from a report's JSON lists. */
const LIST_FIELDS = ['securityStatus.encryptionMethod', 'securityStatus.passwordPolicyCompliant', 'securityStatus.localAccounts', 'securityStatus.adminAccounts'];

describe('securityStatus filter fields', () => {
  it('every field is device-reported', () => {
    expect(Object.keys(fields).length).toBeGreaterThan(0);
    for (const [name, field] of Object.entries(fields)) expect(field.deviceReported, name).toBe(true);
    const compiled = compileDeviceListProjections([{ name: 'securityStatus' }]);
    expect([...compiled.deviceReportedFields].sort()).toEqual(Object.keys(fields).sort());
  });

  it('is one EXISTS over the report row, or one NOT EXISTS where a device that never reported matches', () => {
    expect(compile('securityStatus.firewallEnabled', 'equals', true)).toMatch(/^EXISTS \(SELECT 1 FROM "security_status" sf WHERE/);
    expect(compile('securityStatus.firewallEnabled', 'notEquals', true)).toMatch(/^NOT EXISTS \(SELECT 1 FROM "security_status" sf WHERE/);
    expect(compile('securityStatus.firewallEnabled', 'isNull')).toMatch(/^NOT EXISTS/);
    expect(compile('securityStatus.provider', 'equals', 'other')).toMatch(/^NOT EXISTS/);
    expect(compile('securityStatus.threatsDetected', 'lessThan', 1)).toMatch(/^NOT EXISTS/);
    expect(compile('securityStatus.threatsDetected', 'greaterThan', 0)).toMatch(/^EXISTS/);
    for (const [field, operator, value] of FILTERS) {
      if (!LIST_FIELDS.includes(field)) expect(compile(field, operator, value).match(/EXISTS/g), field).toHaveLength(1);
    }
  });

  it('the fields read from a report\'s JSON lists share one read per device, never reported included', () => {
    expect(Object.entries(fields).filter(([, f]) => f.sharedRead).map(([name]) => name).sort()).toEqual([...LIST_FIELDS].sort());
    for (const [field, operator, value] of FILTERS.filter(([name]) => LIST_FIELDS.includes(name))) {
      const leaf = compile(field, operator, value);
      expect(leaf, field).toMatch(/^\(list_filter_security_status\..*\) IS TRUE$/);
      expect(leaf, field).not.toMatch(/SELECT|jsonb/);
    }
    const reads = compileDeviceListProjections([{ name: 'securityStatus' }]).filterReads;
    expect([...reads.keys()].sort()).toEqual([...LIST_FIELDS].sort());
    expect(new Set(reads.values()).size).toBe(1);
    const read = render([...reads.values()][0]!).sql;
    expect(read).toMatch(/OFFSET 0\s*\) list_filter_security_status ON true$/);
    expect(read.match(/"security_status" sf\b/g)).toHaveLength(1);
    expect(read).toContain('sf.device_id = "devices"."id" AND sf.org_id = "devices"."org_id"');
  });

  /** Every statement part that reads a value made from a report's JSON. */
  const jsonReads = (): string[] => {
    const compiled = compileDeviceListProjections([{ name: 'securityStatus' }]);
    const sorts = LIST_FIELDS.map((field) => securityStatusProjection.candidateSortKeys![field]!({}));
    return [...compiled.joins, ...compiled.filterReads.values(), ...sorts].map((part) => render(part).sql);
  };

  it('every walk of a report\'s lists reads a bounded slice of it', () => {
    for (const text of jsonReads()) {
      // The lists are cut where the report is read...
      expect(text.match(/'\$\[0 to 99\]'\) AS json_(volumes|checks)\b/g)).toHaveLength(2);
      expect(text.match(/jsonb_array_elements\(jsonb_path_query_array\([\s\S]*?'\$\[0 to 999\]'\)\) a\(account\)/g)).toHaveLength(1);
      // ...and nothing else is walked.
      const walks = text.match(/jsonb_array_elements\((jsonb_path_query_array|\w+\.\w+)/g) ?? [];
      expect(walks).toHaveLength(text.match(/jsonb_array_elements\(/g)!.length);
      for (const walk of walks) expect(walk).toMatch(/\((jsonb_path_query_array|[br]\.json_(volumes|checks))$/);
    }
  });

  it('names each JSON column of a report once, below two levels the planner keeps apart', () => {
    for (const text of jsonReads()) {
      for (const column of ['encryption_details', 'password_policy_summary', 'local_admin_summary']) {
        expect(text.match(new RegExp(`\\b${column}\\b`, 'g')), column).toHaveLength(1);
        expect(text).toMatch(new RegExp(`\\b${column} \\|\\| '\\{\\}'::jsonb AS json_`));
      }
      expect(text).toMatch(/OFFSET 0\) doc\s+OFFSET 0\) r\b/);
    }
    // No other statement reads one.
    const others = [...Object.entries(securityStatusProjection.candidateSortKeys!).filter(([key]) => !LIST_FIELDS.includes(key)).map(([, value]) => render(value({})).sql),
      ...Object.values(securityStatusProjection.select).map((value) => render(value).sql), ...FILTERS.map(([field, operator, value]) => compile(field, operator, value))];
    for (const text of others) expect(text).not.toMatch(/encryption_details|password_policy_summary|local_admin_summary/);
  });

  it('an offline device answers a posture filter whatever it reported', () => {
    expect(compile('securityStatus.status', 'equals', 'protected')).toMatch(/^\("devices"\."status" = 'online' AND /);
    expect(compile('securityStatus.status', 'equals', 'offline')).toMatch(/^\("devices"\."status" IS DISTINCT FROM 'online' OR /);
    expect(compile('securityStatus.riskLevel', 'in', ['medium'])).toMatch(/^\("devices"\."status" IS DISTINCT FROM 'online' OR /);
  });

  it('refuses a value the field cannot have and an operator it does not take', () => {
    const refusals: Array<[string, string, unknown]> = [
      ['securityStatus.status', 'equals', 'healthy'], ['securityStatus.status', 'in', []], ['securityStatus.status', 'in', ['offline', 'x']],
      ['securityStatus.status', 'contains', 'off'], ['securityStatus.riskLevel', 'equals', null], ['securityStatus.provider', 'equals', 'acme'],
      ['securityStatus.encryptionStatus', 'equals', 'unknown'], ['securityStatus.encryptionMethod', 'equals', ''],
      ['securityStatus.encryptionMethod', 'equals', 'x'.repeat(101)], ['securityStatus.firewallEnabled', 'equals', 'true'],
      ['securityStatus.firewallEnabled', 'in', [true]], ['securityStatus.recoveryKeyEscrowed', 'isNull', undefined],
      ['securityStatus.passwordPolicyCompliant', 'equals', 1], ['securityStatus.threatsDetected', 'greaterThan', -1],
      ['securityStatus.adminAccounts', 'equals', 1.5], ['securityStatus.localAccounts', 'in', [1]],
    ];
    for (const [field, operator, value] of refusals) {
      expect(() => fields[field]!.compile(operator, value, {}), `${field} ${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });

  it('binds filter values as parameters', () => {
    const out = render(sql`${fields['securityStatus.encryptionMethod']!.compile('equals', `x' OR 1=1`, {})}`);
    expect(out.sql).not.toContain('OR 1=1');
    expect(out.params).toContain(`x' OR 1=1`);
  });
});
