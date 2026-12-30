import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { DEVICE_FACTS, deviceFactField, DEVICE_LIST_SECURITY_STATUS_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({
  db: {},
  runOutsideDbContext: vi.fn(<T>(fn: () => T) => fn()),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
  withDbTransaction: vi.fn(),
}));

import { compileDeviceListProjections } from './compile';
import { ANTIVIRUS_STATE_ORDER, securityStatusProjection } from './securityStatus';
import { listValuesRead, securityListFields } from './securityStatusListFields';
import { THRESHOLD_CHECKS } from './securityStatusValues';
import { deviceFactCompiler } from '../../deviceFacts';
import { FilterValueError } from '../../filterSqlBase';
import { parsePasswordPolicySummary } from '../../../routes/security/helpers';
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
  ['securityStatus.reported', 'equals', false], ['securityStatus.status', 'notEquals', 'protected'],
  ['securityStatus.antivirusStatus', 'equals', 'unknown'], ['securityStatus.antivirusStatus', 'notIn', ['protected']],
];

describe('the antivirus status (#14548)', () => {
  it('reads real-time protection and the threat count only, never the device state, firewall or encryption', () => {
    const text = compile('securityStatus.antivirusStatus', 'equals', 'protected');
    expect(text).toContain('sf.real_time_protection');
    expect(text).toContain('sf.threat_count');
    expect(text).not.toMatch(/"devices"\."status"|firewall_enabled|encryption_status/);
  });

  it('sorts protected, unknown, unprotected, and takes only those values', () => {
    expect(ANTIVIRUS_STATE_ORDER).toEqual(['protected', 'unknown', 'unprotected']);
    expect(() => compile('securityStatus.antivirusStatus', 'equals', 'offline')).toThrow(FilterValueError);
    expect(() => compile('securityStatus.antivirusStatus', 'equals', 'at_risk')).toThrow(FilterValueError);
  });
});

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
    // The lateral's report and the escrow value's key read, one per sort key, one per filter that reads its own row, and the one the list filters share.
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
    for (const [key, value] of Object.entries(securityStatusProjection.candidateSortKeys!)) {
      // A device with no report row sorts by NULL (last both ways); escrow is not a report value.
      if (key !== 'securityStatus.recoveryKeyEscrowed') {
        expect(render(value({})).sql, key).toMatch(/^SELECT (c\.id, \(CASE WHEN sk\.device_id IS NOT NULL THEN|r\.id, \(CASE WHEN r\.reported THEN)/);
      }
      expect(render(value({})).sql).toMatch(/^SELECT (c\.id, [\s\S]* AS sort_value\s+FROM list_candidates c|r\.id, [\s\S]* AS sort_value\s+FROM \(SELECT doc\.\*, [\s\S]*\s+FROM \(SELECT c\.id, [\s\S]*\s+FROM list_candidates c)/);
    }
    expect(() => compileDeviceListProjections([{ name: 'securityStatus' }])).not.toThrow();
  });

  it('a row with no agent has no report: reported false, every report value null, no escrowed key', () => {
    expect(securityStatusProjection.empty).toEqual({
      reported: false, provider: null, providerVersion: null, definitionsVersion: null, definitionsUpdatedAt: null,
      realTimeProtection: null, threatsDetected: null, lastScanAt: null, lastScanType: null,
      status: null, antivirusStatus: null, riskLevel: null, gatekeeperEnabled: null, firewallEnabled: null,
      encryptionStatus: null, encryptionMethod: null, encryptionVolumes: null,
      recoveryKeyEscrowed: false, passwordPolicyCompliant: null, passwordPolicyChecks: null,
      localAccounts: null, adminAccounts: null,
    });
    expect(Object.keys(securityStatusProjection.empty!).sort()).toEqual(Object.keys(securityStatusProjection.select).sort());
    const { checks } = parsePasswordPolicySummary(null, 'windows');
    expect(THRESHOLD_CHECKS.map(({ rule, key, required }) => ({ rule, key, required })))
      .toEqual(checks.map(({ rule, key, required }) => ({ rule, key, required })));
    expect(deviceFactField('securityStatus.provider')!.values).toEqual(Object.keys(providerCatalog));
  });

  it('every report value is masked by reported: null on a device with no report row', () => {
    const select = securityStatusProjection.select;
    expect(render(select.reported!).sql).toBe('list_proj_security_status.reported');
    expect(render(securityStatusProjection.lateral({})).sql).toContain('(ss.device_id IS NOT NULL) AS reported');
    const fromReport = Object.keys(select).filter((key) => !['reported', 'recoveryKeyEscrowed'].includes(key)
      // Plain columns of the report row: NULL without one already.
      && !['providerVersion', 'definitionsVersion', 'definitionsUpdatedAt', 'realTimeProtection', 'lastScanAt', 'lastScanType', 'gatekeeperEnabled', 'firewallEnabled'].includes(key));
    expect(fromReport.sort()).toEqual(['adminAccounts', 'antivirusStatus', 'encryptionMethod', 'encryptionStatus', 'encryptionVolumes', 'localAccounts',
      'passwordPolicyChecks', 'passwordPolicyCompliant', 'provider', 'riskLevel', 'status', 'threatsDetected'].sort());
    for (const key of fromReport) {
      expect(render(select[key as keyof typeof select]!).sql, key).toMatch(/^\(CASE WHEN list_proj_security_status\.reported THEN /);
    }
    expect(render(select.recoveryKeyEscrowed!).sql).toBe('list_proj_security_status.escrowed');
  });
});

/** The fields whose value is read from a report's JSON. */
const LIST_FIELDS = ['securityStatus.encryptionStatus', 'securityStatus.encryptionMethod', 'securityStatus.passwordPolicyCompliant', 'securityStatus.localAccounts', 'securityStatus.adminAccounts'];

describe('securityStatus filter fields', () => {
  it("the projection uses the fact's own compile function", () => {
    const facts = DEVICE_FACTS.security.fields.map(({ key }) => key);
    expect(Object.keys(fields).sort()).toEqual([...facts, ...LIST_FIELDS, 'securityStatus.status', 'securityStatus.riskLevel'].sort());
    for (const key of facts) {
      expect(fields[key]!.compile, key).toBe(deviceFactCompiler(key)!.compile);
      expect(fields[key]!.sharedRead, key).toBeUndefined();
    }
    for (const key of LIST_FIELDS) {
      expect(fields[key]!.compile, key).toBe(securityListFields[key]!.compile);
      expect(fields[key]!.sharedRead, key).toBe(true);
    }
    // One read for the five, which a list and its tile counts join once: they remove a read named twice by identity.
    const { filterReads } = compileDeviceListProjections([{ name: 'securityStatus' }]);
    expect([...filterReads.keys()].sort()).toEqual([...LIST_FIELDS].sort());
    expect(new Set(filterReads.values()).size).toBe(1);
    expect(render([...filterReads.values()][0]!)).toEqual(render(listValuesRead()));
  });

  it('every field is device-reported, reported included', () => {
    expect(fields['securityStatus.reported']).toBeDefined();
    expect(Object.keys(fields).length).toBeGreaterThan(0);
    for (const [name, field] of Object.entries(fields)) expect(field.deviceReported, name).toBe(true);
    const compiled = compileDeviceListProjections([{ name: 'securityStatus' }]);
    expect([...compiled.deviceReportedFields].sort()).toEqual(Object.keys(fields).sort());
  });

  it('a value filter is one EXISTS over the report row on either side: a device with no row matches neither', () => {
    for (const [field, operator, value] of [
      ['securityStatus.firewallEnabled', 'equals', true], ['securityStatus.firewallEnabled', 'notEquals', true],
      ['securityStatus.firewallEnabled', 'isNull', undefined], ['securityStatus.firewallEnabled', 'isNotNull', undefined],
      ['securityStatus.provider', 'equals', 'other'], ['securityStatus.provider', 'notIn', ['sophos']],
      ['securityStatus.threatsDetected', 'lessThan', 1], ['securityStatus.threatsDetected', 'greaterThan', 0],
      ['securityStatus.status', 'equals', 'offline'], ['securityStatus.status', 'notIn', ['protected']],
      ['securityStatus.riskLevel', 'equals', 'medium'],
    ] as Array<[string, string, unknown]>) {
      const leaf = compile(field, operator, value);
      expect(leaf, `${field} ${operator}`).toMatch(/^(\("devices"\."status" = 'online' AND )?EXISTS \(SELECT 1 FROM "security_status" sf WHERE/);
      expect(leaf, `${field} ${operator}`).not.toMatch(/NOT EXISTS/);
    }
    for (const [field, operator, value] of FILTERS) {
      if (!LIST_FIELDS.includes(field)) expect(compile(field, operator, value).match(/EXISTS/g), field).toHaveLength(1);
    }
  });

  it('reported is whether the device has a report row', () => {
    const row = 'EXISTS (SELECT 1 FROM "security_status" sf WHERE sf.device_id = "devices"."id" AND sf.org_id = "devices"."org_id")';
    expect(compile('securityStatus.reported', 'equals', true)).toBe(row);
    expect(compile('securityStatus.reported', 'notEquals', false)).toBe(row);
    expect(compile('securityStatus.reported', 'equals', false)).toBe(`NOT ${row}`);
    expect(compile('securityStatus.reported', 'notEquals', true)).toBe(`NOT ${row}`);
  });

  it('the fields read from a report\'s JSON share one read per device', () => {
    expect(Object.entries(fields).filter(([, f]) => f.sharedRead).map(([name]) => name).sort()).toEqual([...LIST_FIELDS].sort());
    for (const [field, operator, value] of FILTERS.filter(([name]) => LIST_FIELDS.includes(name))) {
      const leaf = compile(field, operator, value);
      // A device with no report row reads `reported` false there, and the leaf is never true.
      expect(leaf, field).toMatch(/^\(list_filter_security_status\.reported AND \(list_filter_security_status\..*\)\) IS TRUE$/);
      expect(leaf, field).not.toMatch(/SELECT|jsonb/);
    }
    const reads = compileDeviceListProjections([{ name: 'securityStatus' }]).filterReads;
    expect([...reads.keys()].sort()).toEqual([...LIST_FIELDS].sort());
    expect(new Set(reads.values()).size).toBe(1);
    const read = render([...reads.values()][0]!).sql;
    expect(read).toMatch(/OFFSET 0\s*\) list_filter_security_status ON true$/);
    expect(read.match(/"security_status" sf\b/g)).toHaveLength(1);
    expect(read).toContain('sf.device_id = "devices"."id" AND sf.org_id = "devices"."org_id"');
    expect(read).toContain('(sf.device_id IS NOT NULL) AS reported');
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
      for (const walk of walks) expect(walk).toMatch(/\((jsonb_path_query_array|[brs]\.json_(volumes|checks))$/);
    }
  });

  it('names each JSON column of a report once (the encryption details in two CASEs that never both hold), below two levels the planner keeps apart', () => {
    for (const text of jsonReads()) {
      const details = [...text.matchAll(/ (=|<>) 'unknown' THEN (\w+)\.encryption_details \|\| '\{\}'::jsonb END\) AS json_encryption_(unread|read)\b/g)];
      expect(details.map((match) => [match[1], match[3]])).toEqual([['=', 'unread'], ['<>', 'read']]);
      expect(text.match(/\bencryption_details\b/g)).toHaveLength(2);
      for (const column of ['password_policy_summary', 'local_admin_summary']) {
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

  it('an offline device with a report answers a posture filter whatever it reported', () => {
    expect(compile('securityStatus.status', 'equals', 'protected')).toMatch(/^\("devices"\."status" = 'online' AND EXISTS /);
    expect(compile('securityStatus.status', 'equals', 'offline')).toMatch(/^EXISTS \(SELECT 1 FROM "security_status" sf WHERE [\s\S]*\(CASE WHEN "devices"\."status" = 'online' THEN [\s\S]* ELSE \$\d+ END\)/);
    expect(compile('securityStatus.riskLevel', 'in', ['medium'])).toMatch(/^EXISTS \(SELECT 1 FROM "security_status" sf WHERE [\s\S]*CASE WHEN "devices"\."status" = 'online'/);
  });

  it('refuses a value the field cannot have and an operator it does not take', () => {
    const refusals: Array<[string, string, unknown]> = [
      ['securityStatus.status', 'equals', 'healthy'], ['securityStatus.status', 'in', []], ['securityStatus.status', 'in', ['offline', 'x']],
      ['securityStatus.status', 'contains', 'off'], ['securityStatus.riskLevel', 'equals', null], ['securityStatus.provider', 'equals', 'acme'],
      ['securityStatus.encryptionStatus', 'equals', 'not_reported'], ['securityStatus.encryptionMethod', 'equals', ''],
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
