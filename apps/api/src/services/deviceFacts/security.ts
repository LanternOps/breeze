/**
 * The security facts (#15690): what each one means on a device, in one
 * function each. The device list, its tile counts, export and "all matching",
 * a group's rule and the `securityStatus` projection's filter fields
 * (`deviceListQuery/projections/securityStatus.ts`, which holds the sorts) all
 * compile a fact here.
 *
 * - A condition on a value of the report is one `EXISTS` on the device's own
 *   `security_status` row, pinned to the device and to its organization, under
 *   the caller's row security. A device with no row matches no such condition:
 *   neither `equals x` nor `notEquals x`, `isNull` nor `isNotNull`.
 * - On a device with a row, a NULL value (a reading the agent did not give)
 *   matches `notEquals`, `notIn` and `isNull`, and no other. Counts are the
 *   exception: "is not 3" leaves an unknown count out.
 * - `threatsDetected` has no unknown: a report without a count is stored as 0
 *   (`upsertSecurityStatusForDevice`), so "is 0" finds a device that sent no
 *   count and one that found no threats alike.
 * - `reported` alone selects the devices with no row (`equals false`).
 *   `recoveryKeyEscrowed` is read from the escrowed keys, not from the report,
 *   and is tested on every device.
 * - A fact reads plain columns only: a condition inside the `EXISTS` can run on
 *   every report a scan passes. The projection's filter fields on the report's
 *   JSON are no facts (`projections/securityStatusListFields.ts`).
 *
 * The filter engine imports this file: it takes from `filterSqlBase.ts`, never
 * from the engine, nor from a file that loads a route or the JSON values.
 */
import { sql, type SQL } from 'drizzle-orm';
import { deviceFactField } from '@breeze/shared';
import { deviceRecoveryKeys, devices, securityStatus } from '../../db/schema';
import { countValue, FilterValueError } from '../filterSqlBase';
import type { DeviceFactFamilyApi } from './types';

/** The columns of a report the values are made from. */
export interface SecurityRow {
  provider: SQL;
  realTimeProtection: SQL;
  threatCount: SQL;
  firewallEnabled: SQL;
  encryptionStatus: SQL;
  /** The column itself: absent from a row of `reportRead`, whose values are made from the JSON instead. */
  encryptionDetails: SQL;
}

/** A `security_status` row under `alias` (a code constant), or a device with no row (the columns then read NULL). */
export function securityRow(alias: string): SecurityRow {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return {
    provider: column('provider'),
    realTimeProtection: column('real_time_protection'),
    threatCount: column('threat_count'),
    firewallEnabled: column('firewall_enabled'),
    encryptionStatus: column('encryption_status'),
    encryptionDetails: column('encryption_details'),
  };
}

/** `normalizeProvider`: a catalog id (the shared definition lists them), else `other`. */
export const providerId = (row: SecurityRow): SQL =>
  sql`(CASE WHEN ${row.provider}::text IN (${sql.join(deviceFactField('securityStatus.provider')!.values!.map((id) => sql`${id}`), sql`, `)}) THEN ${row.provider}::text ELSE 'other' END)`;

/**
 * `computeAntivirusStatus` (#14548): `protected`, `unprotected` or `unknown`
 * from real-time protection and the threat count alone. It does not read the
 * device's state, firewall or encryption, so it holds while a device is offline.
 */
export const antivirusStatus = (row: SecurityRow): SQL =>
  sql`(CASE WHEN ${row.realTimeProtection} IS FALSE OR coalesce(${row.threatCount}, 0) > 0 THEN 'unprotected'
    WHEN ${row.realTimeProtection} IS TRUE THEN 'protected' ELSE 'unknown' END)`;

type Value = string | number | boolean | null;

/** One operator and value, as SQL over a value and as the answer for a value known here. */
export interface Comparison {
  over(value: SQL): SQL;
  holds(value: Value): boolean;
}

/** The listed device has a report row, for which `condition` holds when given. */
const reportRow = (condition?: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${securityStatus} sf WHERE sf.device_id = ${devices.id} AND sf.org_id = ${devices.orgId}${condition ? sql` AND ${condition}` : sql``})`;

/** A condition on the device's report row: a device with no row never matches. */
export const onReport = (value: (row: SecurityRow) => SQL, comparison: Comparison): SQL =>
  reportRow(sql`(${comparison.over(value(securityRow('sf')))}) IS TRUE`);

const textList = (values: readonly string[]): SQL => sql`(${sql.join(values.map((value) => sql`${value}::text`), sql`, `)})`;

/** `equals`, `notEquals`, `in`, `notIn` over text; `allowed` names every value the field can have, absent for free text. */
export function textComparison(field: string, operator: string, value: unknown, allowed?: readonly string[]): Comparison {
  const one = (entry: unknown): string => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 100 || (allowed && !allowed.includes(entry))) {
      throw new FilterValueError(allowed ? `${field} takes one of: ${allowed.join(', ')}` : `${field} takes text of 1 to 100 characters`);
    }
    // Postgres stores no NUL character in a text and refuses a parameter that holds one.
    if (entry.includes('\u0000')) throw new FilterValueError(`${field} takes text without a NUL character`);
    return entry;
  };
  switch (operator) {
    case 'equals': { const v = one(value); return { over: (x) => sql`${x} = ${v}::text`, holds: (x) => x === v }; }
    case 'notEquals': { const v = one(value); return { over: (x) => sql`${x} IS DISTINCT FROM ${v}::text`, holds: (x) => x !== v }; }
    case 'in':
    case 'notIn': {
      if (!Array.isArray(value) || value.length === 0) throw new FilterValueError(`${field} ${operator} takes a list of values`);
      const list = value.map(one);
      const inList = operator === 'in';
      return {
        over: (x) => (inList ? sql`${x} IN ${textList(list)}` : sql`(${x} IS NULL OR ${x} NOT IN ${textList(list)})`),
        holds: (x) => (typeof x === 'string' && list.includes(x)) === inList,
      };
    }
    default: throw new FilterValueError(`${field} does not take the ${operator} operator`);
  }
}

/** `isNull` and `isNotNull`, "is unknown" and "is known"; undefined for another operator. */
function knownComparison(operator: string): Comparison | undefined {
  if (operator !== 'isNull' && operator !== 'isNotNull') return undefined;
  const isNull = operator === 'isNull';
  return { over: (x) => (isNull ? sql`${x} IS NULL` : sql`${x} IS NOT NULL`), holds: (x) => (x === null) === isNull };
}

/** `equals` and `notEquals` a boolean; `isNull` and `isNotNull` where the value can be unreported. */
export function booleanComparison(field: string, operator: string, value: unknown, nullable: boolean): Comparison {
  const known = nullable ? knownComparison(operator) : undefined;
  if (known) return known;
  if (operator !== 'equals' && operator !== 'notEquals') throw new FilterValueError(`${field} does not take the ${operator} operator`);
  if (typeof value !== 'boolean') throw new FilterValueError(`${field} takes true or false`);
  const test = sql.raw(value ? 'TRUE' : 'FALSE');
  return operator === 'equals'
    ? { over: (x) => sql`${x} IS ${test}`, holds: (x) => x === value }
    : { over: (x) => sql`${x} IS NOT ${test}`, holds: (x) => x !== value };
}

const COUNT_HOLDS: Record<string, (x: number, n: number) => boolean> = {
  '=': (x, n) => x === n, '<>': (x, n) => x !== n, '>': (x, n) => x > n, '>=': (x, n) => x >= n, '<': (x, n) => x < n, '<=': (x, n) => x <= n,
};

/** A count's six comparisons, which an unknown count never matches; `isNull` and `isNotNull` where it can be unreported. */
export function countComparison(field: string, operator: string, value: unknown, nullable: boolean): Comparison {
  const known = nullable ? knownComparison(operator) : undefined;
  if (known) return known;
  const { symbol, n } = countValue(field, operator, value);
  return { over: (x) => sql`${x} ${sql.raw(symbol)} ${n}`, holds: (x) => typeof x === 'number' && COUNT_HOLDS[symbol]!(x, n) };
}

/** The facts by their name in the projection; each compiler is handed its whole key, which its refusals name. */
type FactCompiler = (key: string, operator: string, value: unknown) => SQL;

/** The words the shared definition gives a choice. */
const choice = (key: string, operator: string, value: unknown): Comparison => textComparison(key, operator, value, deviceFactField(key)?.values);

const FACTS: Record<string, FactCompiler> = {
  reported: (key, operator, value) => (booleanComparison(key, operator, value, false).holds(true) ? reportRow() : sql`NOT ${reportRow()}`),
  provider: (key, operator, value) => onReport(providerId, choice(key, operator, value)),
  antivirusStatus: (key, operator, value) => onReport(antivirusStatus, choice(key, operator, value)),
  realTimeProtection: (key, operator, value) => onReport((row) => row.realTimeProtection, booleanComparison(key, operator, value, true)),
  firewallEnabled: (key, operator, value) => onReport((row) => row.firewallEnabled, booleanComparison(key, operator, value, true)),
  // A report without a count is stored as 0 and answers as one that says 0: never unknown.
  threatsDetected: (key, operator, value) => onReport((row) => sql`coalesce(${row.threatCount}, 0)`, countComparison(key, operator, value, false)),
  recoveryKeyEscrowed: (key, operator, value) => {
    const comparison = booleanComparison(key, operator, value, false);
    const escrowed = sql`EXISTS (SELECT 1 FROM ${deviceRecoveryKeys} k
      WHERE k.device_id = ${devices.id} AND k.org_id = ${devices.orgId} AND k.status = 'active')`;
    return comparison.holds(true) ? escrowed : sql`NOT ${escrowed}`;
  },
};

export const securityFacts: DeviceFactFamilyApi = {
  compilers: Object.fromEntries(Object.entries(FACTS).map(([name, compile]) => {
    const key = `securityStatus.${name}`;
    return [key, { compile: (operator: string, value: unknown) => compile(key, operator, value) }];
  })),
};
