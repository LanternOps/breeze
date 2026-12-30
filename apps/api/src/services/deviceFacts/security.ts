/**
 * The security facts (#15690): what each one means on a device, in one
 * function each. The device list, its tile counts, export and "all matching",
 * a group's rule and the `securityStatus` projection's filter fields
 * (`deviceListQuery/projections/securityStatus.ts`, which holds the values and
 * the sorts) all compile a fact here.
 *
 * Five filter fields of that projection are compiled here too and are no facts
 * (`securityListFields`): encryption state and method, password compliance and
 * the account counts, which are made from the report's JSON. A list takes them
 * in a request that includes the projection; no rule does.
 *
 * - A condition on a value of the report is one `EXISTS` on the device's own
 *   `security_status` row, pinned to the device and to its organization, under
 *   the caller's row security. A device with no row matches no such condition:
 *   neither `equals x` nor `notEquals x`, `isNull` nor `isNotNull`.
 * - On a device with a row, a NULL value (a reading the agent did not give)
 *   matches `notEquals`, `notIn` and `isNull`, and no other. Counts are the
 *   exception: "is not 3" leaves an unknown count out.
 * - `reported` alone selects the devices with no row (`equals false`).
 *   `recoveryKeyEscrowed` is read from the escrowed keys, not from the report,
 *   and is tested on every device.
 * - A condition on a value made from the report's JSON tests one read of the row
 *   (`read`), made once per device however many conditions test it, and
 *   whatever the plan: a condition inside the `EXISTS` can run on every report
 *   a scan passes, for every device, so it may only read plain columns.
 *
 * The filter engine imports this file: it takes from `filterSqlBase.ts`, never
 * from the engine.
 */
import { sql, type SQL } from 'drizzle-orm';
import { deviceFactField } from '@breeze/shared';
import { deviceRecoveryKeys, devices, securityStatus } from '../../db/schema';
import {
  adminAccounts,
  antivirusStatus,
  encryptionMethod,
  encryptionState,
  localAccounts,
  passwordCompliant,
  providerId,
  reportRead,
  securityReport,
  securityRow,
  type SecurityReport,
  type SecurityRow,
} from '../deviceListQuery/projections/securityStatusValues';
import { countValue, FilterValueError } from '../filterSqlBase';
import type { DeviceFactCompiler, DeviceFactFamilyApi } from './types';

/** The alias of the read the conditions on JSON values share. */
const SECURITY_STATUS_FILTER_ALIAS = 'list_filter_security_status';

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

/** The values made from the report's JSON, by their column in the shared read. */
const LIST_VALUES = {
  encryption_state: (report: SecurityReport) => encryptionState(report),
  encryption_method: (report: SecurityReport) => encryptionMethod(report),
  compliant: passwordCompliant,
  local_accounts: localAccounts,
  admin_accounts: adminAccounts,
} as const;

/**
 * The listed device's `LIST_VALUES` and `reported`: one row per device, as in
 * the projection's lateral (a device with no report row computes the values too, and
 * `reported` false keeps every condition from matching it). `OFFSET 0` keeps it
 * one read: the planner neither repeats an expression that several conditions
 * test nor computes one that none does.
 */
function buildListValuesRead(): SQL {
  const report = securityReport('r');
  const columns = Object.entries(LIST_VALUES).map(([name, value]) => sql`${value(report)} AS ${sql.raw(name)}`);
  return sql`LEFT JOIN LATERAL (
    SELECT r.reported, ${sql.join(columns, sql`, `)}
      FROM ${reportRead('r', 'sf', sql`${devices.osType}`, sql`(sf.device_id IS NOT NULL) AS reported, sf.encryption_status`, sql`FROM (SELECT 1) one
      LEFT JOIN ${securityStatus} sf ON sf.device_id = ${devices.id} AND sf.org_id = ${devices.orgId}`)}
    OFFSET 0
  ) ${sql.raw(SECURITY_STATUS_FILTER_ALIAS)} ON true`;
}

let listValues: SQL | undefined;
/** Always the same object: the list and the tile counts remove a read named twice by identity. */
const listValuesRead = (): SQL => (listValues ??= buildListValuesRead());

/** A condition on one of those values: a device with no report row (`reported` false) never matches. */
const onListValue = (name: keyof typeof LIST_VALUES, comparison: Comparison): SQL =>
  sql`(${sql.raw(`${SECURITY_STATUS_FILTER_ALIAS}.reported`)} AND (${comparison.over(sql.raw(`${SECURITY_STATUS_FILTER_ALIAS}.${name}`))})) IS TRUE`;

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
function booleanComparison(field: string, operator: string, value: unknown, nullable: boolean): Comparison {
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
function countComparison(field: string, operator: string, value: unknown, nullable: boolean): Comparison {
  const known = nullable ? knownComparison(operator) : undefined;
  if (known) return known;
  const { symbol, n } = countValue(field, operator, value);
  return { over: (x) => sql`${x} ${sql.raw(symbol)} ${n}`, holds: (x) => typeof x === 'number' && COUNT_HOLDS[symbol]!(x, n) };
}

/** The facts by their name in the projection; each compiler is handed its whole key, which its refusals name. */
type FactCompiler = (key: string, operator: string, value: unknown) => SQL;

/** The words the shared definition gives a choice. */
const choice = (key: string, operator: string, value: unknown): Comparison => textComparison(key, operator, value, deviceFactField(key)?.values);

/** Facts that stand on `devices`. */
const ROW_FACTS: Record<string, FactCompiler> = {
  reported: (key, operator, value) => (booleanComparison(key, operator, value, false).holds(true) ? reportRow() : sql`NOT ${reportRow()}`),
  provider: (key, operator, value) => onReport(providerId, choice(key, operator, value)),
  antivirusStatus: (key, operator, value) => onReport(antivirusStatus, choice(key, operator, value)),
  realTimeProtection: (key, operator, value) => onReport((row) => row.realTimeProtection, booleanComparison(key, operator, value, true)),
  firewallEnabled: (key, operator, value) => onReport((row) => row.firewallEnabled, booleanComparison(key, operator, value, true)),
  // Stored as 0 where a report has no count: never unknown.
  threatsDetected: (key, operator, value) => onReport((row) => sql`coalesce(${row.threatCount}, 0)`, countComparison(key, operator, value, false)),
  recoveryKeyEscrowed: (key, operator, value) => {
    const comparison = booleanComparison(key, operator, value, false);
    const escrowed = sql`EXISTS (SELECT 1 FROM ${deviceRecoveryKeys} k
      WHERE k.device_id = ${devices.id} AND k.org_id = ${devices.orgId} AND k.status = 'active')`;
    return comparison.holds(true) ? escrowed : sql`NOT ${escrowed}`;
  },
};

/** `readEncryptionState`'s words, in the order a refusal names them. */
const ENCRYPTION_STATES = ['encrypted', 'partial', 'unencrypted', 'unknown'] as const;

/** Page fields that test the shared read. */
const LIST_FIELDS: Record<string, FactCompiler> = {
  encryptionStatus: (key, operator, value) => onListValue('encryption_state', textComparison(key, operator, value, ENCRYPTION_STATES)),
  // Compared as written, with any text: an old link can hold a word that is no choice.
  encryptionMethod: (key, operator, value) => onListValue('encryption_method', textComparison(key, operator, value)),
  passwordPolicyCompliant: (key, operator, value) => onListValue('compliant', booleanComparison(key, operator, value, true)),
  localAccounts: (key, operator, value) => onListValue('local_accounts', countComparison(key, operator, value, true)),
  adminAccounts: (key, operator, value) => onListValue('admin_accounts', countComparison(key, operator, value, true)),
};

const compilers = (facts: Record<string, FactCompiler>, sharedRead: boolean): Record<string, DeviceFactCompiler> =>
  Object.fromEntries(Object.entries(facts).map(([name, compile]) => {
    const key = `securityStatus.${name}`;
    return [key, { compile: (operator: string, value: unknown) => compile(key, operator, value), ...(sharedRead ? { sharedRead } : {}) }];
  }));

export const securityFacts: DeviceFactFamilyApi = {
  compilers: compilers(ROW_FACTS, false),
};

/** The projection's filter fields on the report's JSON, and the one read they share. */
export const securityListFields = {
  compilers: compilers(LIST_FIELDS, true),
  read: listValuesRead,
} satisfies DeviceFactFamilyApi;
