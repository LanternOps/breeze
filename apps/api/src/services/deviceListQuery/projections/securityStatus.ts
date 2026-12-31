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
 * keys, not the report, and keeps its value either way. An account count the
 * report does not give is NULL too, where the endpoint says 0. Reading the list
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
 *   The recovery key is the exception (`escrowedCandidates`).
 * - A filter field is the device fact of the same name, compiled by its one
 *   function (`services/deviceFacts/security.ts`, which says what an unknown
 *   value and a device with no row match), or one of the five fields on the
 *   report's JSON (`securityStatusListFields.ts`). `status` and `riskLevel` are no
 *   facts, for they also depend on whether the device is online; they are
 *   compiled here, by the same rules.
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
import { DEVICE_FACTS, type DeviceListSecurityStatusProjection } from '@breeze/shared';
import { deviceRecoveryKeys, devices, securityStatus } from '../../../db/schema';
import {
  antivirusStatus,
  onReport,
  providerId,
  securityFacts,
  securityRow,
  textComparison,
  type Comparison,
  type SecurityRow,
} from '../../deviceFacts/security';
import { LIST_CANDIDATES } from '../candidates';
import { natural } from '../sort';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';
import { listValuesRead, securityListFields } from './securityStatusListFields';
import {
  adminAccounts,
  encryptionMethod,
  encryptionState,
  encryptionVolumes,
  encryptionWord,
  localAccounts,
  OFFLINE_POSTURE,
  onlinePosture,
  passwordChecks,
  passwordCompliant,
  providerName,
  providerVendor,
  reportRead,
  securityReport,
  type SecurityReport,
} from './securityStatusValues';

/** The alias of the projection's lateral join in the page statement. */
export const SECURITY_STATUS_PROJECTION_ALIAS = 'list_proj_security_status';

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

/**
 * Whether each candidate has an escrowed key: from the keys, not from the
 * report, so it is a yes or a no for a device with no report row too. Such a
 * device stands with the devices of its answer: with a key and in descending
 * order, before every device that reported and has none.
 */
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

/**
 * The posture fields: a device with a report row that is not online has one
 * value whatever it reported. Where that value does not match, only online
 * devices can, and the device's status is tested outside the report read.
 */
function onPosture(field: 'status' | 'riskLevel', comparison: Comparison): SQL {
  if (!comparison.holds(OFFLINE_POSTURE[field])) return sql`(${online} AND ${onReport((row) => onlinePosture(row)[field], comparison)})`;
  return onReport((row) => sql`(CASE WHEN ${online} THEN ${onlinePosture(row)[field]} ELSE ${OFFLINE_POSTURE[field]} END)`, comparison);
}

/** The page fields: they also depend on whether the device is online, so they are no facts. */
const POSTURE_FIELDS: Record<string, DeviceListProjectionFilterField['compile']> = {
  'securityStatus.status': (operator, value) => onPosture('status', textComparison('securityStatus.status', operator, value, SECURITY_STATE_ORDER)),
  'securityStatus.riskLevel': (operator, value) => onPosture('riskLevel', textComparison('securityStatus.riskLevel', operator, value, RISK_LEVEL_ORDER)),
};

/** Every field is device-reported. A fact is compiled by its own function, the one every other list and a group's rule use. */
const filterFields: Record<string, DeviceListProjectionFilterField> = {
  ...Object.fromEntries([...Object.entries(POSTURE_FIELDS), ...Object.entries(securityFacts.compilers).map(([key, { compile }]) => [key, compile] as const)]
    .map(([key, compile]) => [key, { deviceReported: true, compile }])),
  ...securityListFields,
};

type RowValues = Readonly<Record<string, unknown>>;
/** An empty cell's words: the device sent no report, or a report without this value (#14388, #15690). */
const missing = (values: RowValues): string => (values.reported === true ? 'Unknown' : 'Not reported');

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
  // Every fact but the two known for every device, whose cells are never empty, and the fields on the report's JSON.
  exportEmpty: Object.freeze(Object.fromEntries([
    ...DEVICE_FACTS.security.fields.flatMap(({ key, alwaysKnown }) => (alwaysKnown ? [] : [key])),
    ...Object.keys(securityListFields),
  ].map((key) => [key.slice(key.indexOf('.') + 1), missing]))),
  exportCell: Object.freeze({
    // Stored as 0 also where a report has no count: "None reported" says that none was reported, not that there is none.
    threatsDetected: (values: RowValues) => {
      const { threatsDetected } = values;
      if (typeof threatsDetected !== 'number') return missing(values);
      return threatsDetected === 0 ? 'None reported' : String(threatsDetected);
    },
  }),
};
