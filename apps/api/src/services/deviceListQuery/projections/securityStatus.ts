/**
 * The `securityStatus` projection of `POST /devices/query` (feature #13852
 * W6b): each listed device's security report, for the Encryption, Firewall,
 * Password policy and Antivirus pages. It takes no args.
 *
 * `reported` says whether the device has a report row. Every value made from
 * the report is the one the page's own endpoint returns for the device
 * (`securityStatusValues.ts`) when it has one, and NULL when it has none (the
 * endpoints give such a device defaults: unencrypted, non-compliant, provider
 * Other; the list does not). `recoveryKeyEscrowed` is read from the escrowed
 * keys, not the report, and keeps its value either way. Reading the list
 * takes the same `devices:read` grant as those endpoints.
 *
 * Each value reads at most the device's own `security_status` row (unique per
 * device) and whether it has an active `device_recovery_keys` row, both pinned
 * to the device and to its organization (`org_id = devices.org_id`), under row
 * security. Escrow is a yes/no: no key, key id or key detail is read into the
 * row.
 *
 * - The lateral computes the whole value, for the page's rows only.
 * - A sort reads its one value over the matching devices in one pass
 *   (`candidateSortKeys`), joined to their report rows. A device with no row
 *   sorts by NULL: last in both directions (`NULLS LAST`), so the default
 *   status order is protected, offline, at risk, unprotected, then not reported.
 * - A filter on a value is a condition on the device's report row, one
 *   `EXISTS`. A device with no row matches no value filter on either side:
 *   neither `equals x` nor `notEquals x`, `in` nor `notIn`, `isNull` nor
 *   `isNotNull`. On a device with a row the comparison is as before: a NULL
 *   value (a reading the agent did not give) matches `notEquals`, `notIn` and
 *   `isNull`, and no other. `securityStatus.reported` alone selects the devices
 *   with no row (`equals false`); `recoveryKeyEscrowed` is not a report value
 *   and is tested on every device.
 * - A filter on a value made from the report's JSON (encryption state and
 *   method, password compliance, account counts) tests one read of the row
 *   (`filterRead`), made once per device however many conditions test it, and
 *   whatever the plan: a condition inside the `EXISTS` can run on every report
 *   a scan passes, for every device, so it may only read plain columns. The
 *   state alone reads the details of the rows whose state word is unread.
 *
 * Every read of a JSON list is bounded, the same way everywhere
 * (`VOLUMES_READ`, `CHECKS_READ`, `ACCOUNTS_READ`). The lateral, a sort and the
 * shared filter read each take the report's JSON through `reportRead`, which
 * reads a JSON column from storage once per device, not once per entry.
 *
 * Every filter field is device-reported: the report, and the escrowed key, are
 * what the device's agent sent.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListSecurityStatusProjection } from '@breeze/shared';
import { deviceRecoveryKeys, devices, securityStatus } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { LIST_CANDIDATES } from '../candidates';
import { natural } from '../sort';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';
import { countValue } from './patch';
import {
  adminAccounts,
  antivirusStatus,
  encryptionMethod,
  encryptionState,
  encryptionVolumes,
  encryptionWord,
  localAccounts,
  OFFLINE_POSTURE,
  onlinePosture,
  passwordChecks,
  passwordCompliant,
  PROVIDER_IDS,
  providerId,
  providerName,
  providerVendor,
  reportRead,
  securityReport,
  securityRow,
  type SecurityReport,
  type SecurityRow,
} from './securityStatusValues';

/** The alias of the projection's lateral join in the page statement. */
export const SECURITY_STATUS_PROJECTION_ALIAS = 'list_proj_security_status';
/** The alias of the read the filters on JSON lists share. */
const SECURITY_STATUS_FILTER_ALIAS = 'list_filter_security_status';

const argsSchema = z.object({}).strict().default({});

const isoText = (column: SQL): SQL => sql`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// ---------------------------------------------------------------------------
// The lateral
// ---------------------------------------------------------------------------

const alias = sql.raw(SECURITY_STATUS_PROJECTION_ALIAS);
const online = sql`${devices.status} = 'online'`;

function lateral(): SQL {
  // The report's columns, its JSON, and the values several others read (the
  // encryption's word, state and method), once each.
  const report = securityReport('b');
  const state = sql.raw('b.encryption_state');
  const method = sql.raw('b.encryption_method');
  const posture = onlinePosture(report, sql.raw('b.encryption_word'));
  const columns = sql`(ss.device_id IS NOT NULL) AS reported, ss.provider, ss.provider_version, ss.definitions_version, ss.definitions_date, ss.real_time_protection,
               ss.threat_count, ss.last_scan, ss.last_scan_type, ss.gatekeeper_enabled, ss.firewall_enabled,
               ${encryptionWord(securityRow('ss'))} AS encryption_word`;
  // One row per device, as before `reported` was added: a device with no report
  // row computes the values too, and `select` masks every one of them with
  // `reported` (the read's plan is unchanged).
  return sql`LEFT JOIN LATERAL (
    SELECT b.*,
           (CASE WHEN ${online} THEN ${posture.status} ELSE ${OFFLINE_POSTURE.status} END) AS status,
           (CASE WHEN ${online} THEN ${posture.riskLevel} ELSE ${OFFLINE_POSTURE.riskLevel} END) AS risk_level,
           ${encryptionVolumes(report, sql`${devices.osType}`, state, method)} AS volumes,
           EXISTS (SELECT 1 FROM ${deviceRecoveryKeys} k
                    WHERE k.device_id = ${devices.id} AND k.org_id = ${devices.orgId} AND k.status = 'active') AS escrowed,
           ${passwordCompliant(report)} AS compliant,
           ${passwordChecks(report)} AS checks,
           ${localAccounts(report)} AS local_accounts,
           ${adminAccounts(report)} AS admin_accounts
      FROM (
        SELECT s.*, ${encryptionMethod(securityReport('s'), sql.raw('s.encryption_state'))} AS encryption_method
          FROM (
            SELECT r.*, ${encryptionState(securityReport('r'), sql.raw('r.encryption_word'))} AS encryption_state
              FROM ${reportRead('r', 'ss', sql`${devices.osType}`, columns, sql`FROM (SELECT 1) one
              LEFT JOIN ${securityStatus} ss ON ss.device_id = ${devices.id} AND ss.org_id = ${devices.orgId}`)}
            OFFSET 0
          ) s
        OFFSET 0
      ) b
  ) ${alias} ON true`;
}

const at = (column: string): SQL => sql`${alias}.${sql.raw(column)}`;
const page = securityRow(SECURITY_STATUS_PROJECTION_ALIAS);

/** `value` where the device has a report row, else NULL. */
const ifReported = (value: SQL): SQL => sql`(CASE WHEN ${at('reported')} THEN ${value} END)`;

const select: Record<keyof DeviceListSecurityStatusProjection, SQL> = {
  reported: at('reported'),
  provider: ifReported(sql`jsonb_build_object('id', ${providerId(page)}, 'name', ${providerName(page)}, 'vendor', ${providerVendor(page)})`),
  providerVersion: at('provider_version'),
  definitionsVersion: at('definitions_version'),
  definitionsUpdatedAt: isoText(at('definitions_date')),
  realTimeProtection: at('real_time_protection'),
  threatsDetected: ifReported(sql`coalesce(${at('threat_count')}, 0)`),
  lastScanAt: isoText(at('last_scan')),
  lastScanType: at('last_scan_type'),
  status: ifReported(at('status')),
  antivirusStatus: ifReported(antivirusStatus(page)),
  riskLevel: ifReported(at('risk_level')),
  gatekeeperEnabled: at('gatekeeper_enabled'),
  firewallEnabled: at('firewall_enabled'),
  encryptionStatus: ifReported(at('encryption_state')),
  encryptionMethod: ifReported(at('encryption_method')),
  encryptionVolumes: ifReported(at('volumes')),
  // From the escrowed keys, not the report: a device with no report row has a value too.
  recoveryKeyEscrowed: at('escrowed'),
  passwordPolicyCompliant: ifReported(at('compliant')),
  passwordPolicyChecks: ifReported(at('checks')),
  localAccounts: ifReported(at('local_accounts')),
  adminAccounts: ifReported(at('admin_accounts')),
};

/** The value of a network or manual row, which has no agent and no report. */
const empty: DeviceListSecurityStatusProjection = {
  reported: false,
  provider: null,
  providerVersion: null,
  definitionsVersion: null,
  definitionsUpdatedAt: null,
  realTimeProtection: null,
  threatsDetected: null,
  lastScanAt: null,
  lastScanType: null,
  status: null,
  antivirusStatus: null,
  riskLevel: null,
  gatekeeperEnabled: null,
  firewallEnabled: null,
  encryptionStatus: null,
  encryptionMethod: null,
  encryptionVolumes: null,
  recoveryKeyEscrowed: false,
  passwordPolicyCompliant: null,
  passwordPolicyChecks: null,
  localAccounts: null,
  adminAccounts: null,
};

// ---------------------------------------------------------------------------
// Sort values
// ---------------------------------------------------------------------------

const candidates = sql.raw(`${LIST_CANDIDATES} c`);

/** One row per candidate: its id and `value` of its report row (NULL with no row), in one pass. */
function perCandidate(value: (row: SecurityRow) => SQL, { deviceStatus = false } = {}): SQL {
  const status = deviceStatus ? sql` JOIN ${devices} ON ${devices.id} = c.id` : sql``;
  return sql`SELECT c.id, (CASE WHEN sk.device_id IS NOT NULL THEN ${value(securityRow('sk'))} END) AS sort_value
      FROM ${candidates}${status}
      LEFT JOIN ${securityStatus} sk ON sk.device_id = c.id AND sk.org_id = c.org_id`;
}

/** The same for a value made from the report's JSON. */
const reportPerCandidate = (value: (report: SecurityReport) => SQL): SQL => sql`SELECT r.id, (CASE WHEN r.reported THEN ${value(securityReport('r'))} END) AS sort_value
      FROM ${reportRead('r', 'sk', sql`${devices.osType}`, sql`c.id, sk.encryption_status, (sk.device_id IS NOT NULL) AS reported`, sql`FROM ${candidates}
      LEFT JOIN ${devices} ON ${devices.id} = c.id
      LEFT JOIN ${securityStatus} sk ON sk.device_id = c.id AND sk.org_id = c.org_id`)}`;

const rank = (value: SQL, order: readonly string[]): SQL =>
  sql`(CASE ${value} ${sql.join(order.map((name, i) => sql`WHEN ${name} THEN ${sql.raw(String(i))}`), sql` `)} END)`;

/**
 * Ascending order of each ranked value: the postures from the healthiest,
 * encryption from none to whole, with an unread state after the known gap.
 */
export const SECURITY_STATE_ORDER = ['protected', 'offline', 'at_risk', 'unprotected'] as const;
/** The antivirus status from the healthiest: an unread device sorts between protected and unprotected. */
export const ANTIVIRUS_STATE_ORDER = ['protected', 'unknown', 'unprotected'] as const;
export const RISK_LEVEL_ORDER = ['low', 'medium', 'high', 'critical'] as const;
export const ENCRYPTION_STATE_ORDER = ['unencrypted', 'unknown', 'partial', 'encrypted'] as const;

const postureRank = (field: 'status' | 'riskLevel', order: readonly string[]) => (): SQL =>
  perCandidate((row) => rank(sql`(CASE WHEN ${online} THEN ${onlinePosture(row)[field]} ELSE ${OFFLINE_POSTURE[field]} END)`, order), { deviceStatus: true });

const escrowedCandidates = (): SQL => sql`SELECT c.id, (e.device_id IS NOT NULL) AS sort_value
      FROM ${candidates}
      LEFT JOIN (SELECT DISTINCT k.device_id FROM ${deviceRecoveryKeys} k
                   JOIN ${sql.raw(`${LIST_CANDIDATES} kc`)} ON kc.id = k.device_id AND kc.org_id = k.org_id
                  WHERE k.status = 'active') e ON e.device_id = c.id`;

const column = (name: string) => (): SQL => perCandidate(() => sql.raw(`sk.${name}`));

const SORT_VALUES: Record<string, { type: string; value: () => SQL }> = {
  'securityStatus.status': { type: 'integer', value: postureRank('status', SECURITY_STATE_ORDER) },
  'securityStatus.antivirusStatus': { type: 'integer', value: () => perCandidate((row) => rank(antivirusStatus(row), ANTIVIRUS_STATE_ORDER)) },
  'securityStatus.riskLevel': { type: 'integer', value: postureRank('riskLevel', RISK_LEVEL_ORDER) },
  'securityStatus.provider': { type: 'text', value: () => perCandidate((row) => natural(providerName(row))) },
  'securityStatus.realTimeProtection': { type: 'boolean', value: column('real_time_protection') },
  'securityStatus.threatsDetected': { type: 'integer', value: () => perCandidate(() => sql`coalesce(sk.threat_count, 0)`) },
  'securityStatus.lastScanAt': { type: 'timestamp without time zone', value: column('last_scan') },
  'securityStatus.definitionsUpdatedAt': { type: 'timestamp without time zone', value: column('definitions_date') },
  'securityStatus.firewallEnabled': { type: 'boolean', value: column('firewall_enabled') },
  'securityStatus.encryptionStatus': { type: 'integer', value: () => reportPerCandidate((report) => rank(encryptionState(report), ENCRYPTION_STATE_ORDER)) },
  'securityStatus.encryptionMethod': { type: 'text', value: () => reportPerCandidate((report) => natural(encryptionMethod(report))) },
  'securityStatus.recoveryKeyEscrowed': { type: 'boolean', value: escrowedCandidates },
  'securityStatus.passwordPolicyCompliant': { type: 'boolean', value: () => reportPerCandidate(passwordCompliant) },
  'securityStatus.localAccounts': { type: 'double precision', value: () => reportPerCandidate(localAccounts) },
  'securityStatus.adminAccounts': { type: 'double precision', value: () => reportPerCandidate(adminAccounts) },
};

// ---------------------------------------------------------------------------
// Filter fields
// ---------------------------------------------------------------------------

type Value = string | number | boolean | null;

/** One operator and value, as SQL over a value and as the answer for a value known here. */
interface Comparison {
  over(value: SQL): SQL;
  holds(value: Value): boolean;
}

/** The listed device has a report row, for which `condition` holds when given. */
const reportRow = (condition?: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${securityStatus} sf WHERE sf.device_id = ${devices.id} AND sf.org_id = ${devices.orgId}${condition ? sql` AND ${condition}` : sql``})`;

/** A condition on the device's report row: a device with no row never matches. */
const onReport = (value: (row: SecurityRow) => SQL, comparison: Comparison): SQL =>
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
 * the page's lateral (a device with no report row computes the values too, and
 * `reported` false keeps every condition from matching it). `OFFSET 0` keeps it
 * one read: the planner neither repeats an expression that several conditions
 * test nor computes one that none does.
 */
function listValuesRead(): SQL {
  const report = securityReport('r');
  const columns = Object.entries(LIST_VALUES).map(([name, value]) => sql`${value(report)} AS ${sql.raw(name)}`);
  return sql`LEFT JOIN LATERAL (
    SELECT r.reported, ${sql.join(columns, sql`, `)}
      FROM ${reportRead('r', 'sf', sql`${devices.osType}`, sql`(sf.device_id IS NOT NULL) AS reported, sf.encryption_status`, sql`FROM (SELECT 1) one
      LEFT JOIN ${securityStatus} sf ON sf.device_id = ${devices.id} AND sf.org_id = ${devices.orgId}`)}
    OFFSET 0
  ) ${sql.raw(SECURITY_STATUS_FILTER_ALIAS)} ON true`;
}

/** A condition on one of those values: a device with no report row (`reported` false) never matches. */
const onListValue = (name: keyof typeof LIST_VALUES, comparison: Comparison): SQL =>
  sql`(${sql.raw(`${SECURITY_STATUS_FILTER_ALIAS}.reported`)} AND (${comparison.over(sql.raw(`${SECURITY_STATUS_FILTER_ALIAS}.${name}`))})) IS TRUE`;

/**
 * The posture fields: a device with a report row that is not online has one
 * value whatever it reported. Where that value does not match, only online
 * devices can, and the device's status is tested outside the report read.
 */
function onPosture(field: 'status' | 'riskLevel', comparison: Comparison): SQL {
  if (!comparison.holds(OFFLINE_POSTURE[field])) return sql`(${online} AND ${onReport((row) => onlinePosture(row)[field], comparison)})`;
  return onReport((row) => sql`(CASE WHEN ${online} THEN ${onlinePosture(row)[field]} ELSE ${OFFLINE_POSTURE[field]} END)`, comparison);
}

const textList = (values: readonly string[]): SQL => sql`(${sql.join(values.map((value) => sql`${value}::text`), sql`, `)})`;

/** `equals`, `notEquals`, `in`, `notIn` over text; `allowed` names every value the field can have, absent for free text. */
function textComparison(field: string, operator: string, value: unknown, allowed?: readonly string[]): Comparison {
  const one = (entry: unknown): string => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 100 || (allowed && !allowed.includes(entry))) {
      throw new FilterValueError(allowed ? `${field} takes one of: ${allowed.join(', ')}` : `${field} takes text of 1 to 100 characters`);
    }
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

/** `equals` and `notEquals` a boolean; `isNull` and `isNotNull` where the value can be unreported. */
function booleanComparison(field: string, operator: string, value: unknown, nullable: boolean): Comparison {
  if (nullable && (operator === 'isNull' || operator === 'isNotNull')) {
    const isNull = operator === 'isNull';
    return { over: (x) => (isNull ? sql`${x} IS NULL` : sql`${x} IS NOT NULL`), holds: (x) => (x === null) === isNull };
  }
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

function countComparison(field: string, operator: string, value: unknown): Comparison {
  const { symbol, n } = countValue(field, operator, value);
  return { over: (x) => sql`${x} ${sql.raw(symbol)} ${n}`, holds: (x) => typeof x === 'number' && COUNT_HOLDS[symbol]!(x, n) };
}

/** Every field is device-reported. */
const field = (compile: (operator: string, value: unknown) => SQL): DeviceListProjectionFilterField => ({ deviceReported: true, compile });

/** A field that tests the shared read. */
const listField = (compile: (operator: string, value: unknown) => SQL): DeviceListProjectionFilterField => ({ ...field(compile), sharedRead: true });

const SECURITY_STATES = [...SECURITY_STATE_ORDER];
const ANTIVIRUS_STATES = [...ANTIVIRUS_STATE_ORDER];
const RISK_LEVELS = [...RISK_LEVEL_ORDER];
const ENCRYPTION_STATES = [...ENCRYPTION_STATE_ORDER];

const filterFields: Record<string, DeviceListProjectionFilterField> = {
  'securityStatus.reported': field((operator, value) => {
    const comparison = booleanComparison('securityStatus.reported', operator, value, false);
    return comparison.holds(true) ? reportRow() : sql`NOT ${reportRow()}`;
  }),
  'securityStatus.status': field((operator, value) => onPosture('status', textComparison('securityStatus.status', operator, value, SECURITY_STATES))),
  'securityStatus.antivirusStatus': field((operator, value) =>
    onReport(antivirusStatus, textComparison('securityStatus.antivirusStatus', operator, value, ANTIVIRUS_STATES))),
  'securityStatus.riskLevel': field((operator, value) => onPosture('riskLevel', textComparison('securityStatus.riskLevel', operator, value, RISK_LEVELS))),
  'securityStatus.provider': field((operator, value) => onReport(providerId, textComparison('securityStatus.provider', operator, value, PROVIDER_IDS))),
  'securityStatus.realTimeProtection': field((operator, value) =>
    onReport((row) => row.realTimeProtection, booleanComparison('securityStatus.realTimeProtection', operator, value, true))),
  'securityStatus.threatsDetected': field((operator, value) =>
    onReport((row) => sql`coalesce(${row.threatCount}, 0)`, countComparison('securityStatus.threatsDetected', operator, value))),
  'securityStatus.firewallEnabled': field((operator, value) =>
    onReport((row) => row.firewallEnabled, booleanComparison('securityStatus.firewallEnabled', operator, value, true))),
  'securityStatus.encryptionStatus': listField((operator, value) =>
    onListValue('encryption_state', textComparison('securityStatus.encryptionStatus', operator, value, ENCRYPTION_STATES))),
  'securityStatus.encryptionMethod': listField((operator, value) =>
    onListValue('encryption_method', textComparison('securityStatus.encryptionMethod', operator, value))),
  'securityStatus.recoveryKeyEscrowed': field((operator, value) => {
    const comparison = booleanComparison('securityStatus.recoveryKeyEscrowed', operator, value, false);
    const escrowed = sql`EXISTS (SELECT 1 FROM ${deviceRecoveryKeys} k
      WHERE k.device_id = ${devices.id} AND k.org_id = ${devices.orgId} AND k.status = 'active')`;
    return comparison.holds(true) ? escrowed : sql`NOT ${escrowed}`;
  }),
  'securityStatus.passwordPolicyCompliant': listField((operator, value) =>
    onListValue('compliant', booleanComparison('securityStatus.passwordPolicyCompliant', operator, value, true))),
  'securityStatus.localAccounts': listField((operator, value) => onListValue('local_accounts', countComparison('securityStatus.localAccounts', operator, value))),
  'securityStatus.adminAccounts': listField((operator, value) => onListValue('admin_accounts', countComparison('securityStatus.adminAccounts', operator, value))),
};

export const securityStatusProjection: DeviceListProjection = {
  name: 'securityStatus',
  argsSchema,
  lateral,
  select,
  empty: Object.freeze({ ...empty }),
  candidateSortKeys: Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { value }]) => [key, value])),
  sortKeyTypes: Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { type }]) => [key, type])),
  filterRead: listValuesRead,
  filterFields,
  // The words the pages show. Firewall: a report without a reading is Unknown, a
  // device with no report stays blank (#14388).
  exportEmpty: Object.freeze({
    firewallEnabled: (values: Readonly<Record<string, unknown>>) => (values.reported === true ? 'Unknown' : null),
    // Empty only for a device with no report: a report always has a state, `unknown` included.
    encryptionStatus: () => 'Not reported',
    passwordPolicyCompliant: (values: Readonly<Record<string, unknown>>) => (values.reported === true ? 'Unknown' : 'Not reported'),
  }),
};
