/**
 * The filter fields of the `securityStatus` projection that are made from the
 * report's JSON: encryption state and method, password compliance and the two
 * account counts. They are no device facts (#15690): a request filters by them
 * when it includes the projection, and no rule does. The comparisons are the
 * facts' own (`services/deviceFacts/security.ts`), so an unknown value and a
 * device with no report answer alike.
 *
 * Every condition tests one read of the device's report row (`listValuesRead`),
 * made once per device however many conditions test it, and whatever the plan: a
 * condition inside an `EXISTS` can run on every report a scan passes, for every
 * device, so it may only read plain columns.
 */
import { sql, type SQL } from 'drizzle-orm';
import { devices, securityStatus } from '../../../db/schema';
import { booleanComparison, countComparison, textComparison, type Comparison } from '../../deviceFacts/security';
import type { DeviceListProjectionFilterField } from './index';
import {
  adminAccounts,
  encryptionMethod,
  encryptionState,
  localAccounts,
  passwordCompliant,
  reportRead,
  securityReport,
  type SecurityReport,
} from './securityStatusValues';

/** The alias of the read the conditions share. */
const SECURITY_STATUS_FILTER_ALIAS = 'list_filter_security_status';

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
export function listValuesRead(): SQL {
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

/** `readEncryptionState`'s words, in the order a refusal names them. */
const ENCRYPTION_STATES = ['encrypted', 'partial', 'unencrypted', 'unknown'] as const;

const COMPILERS: Record<string, (key: string, operator: string, value: unknown) => SQL> = {
  encryptionStatus: (key, operator, value) => onListValue('encryption_state', textComparison(key, operator, value, ENCRYPTION_STATES)),
  // Compared as written, with any text: an old link can hold a word that is no choice.
  encryptionMethod: (key, operator, value) => onListValue('encryption_method', textComparison(key, operator, value)),
  passwordPolicyCompliant: (key, operator, value) => onListValue('compliant', booleanComparison(key, operator, value, true)),
  localAccounts: (key, operator, value) => onListValue('local_accounts', countComparison(key, operator, value, true)),
  adminAccounts: (key, operator, value) => onListValue('admin_accounts', countComparison(key, operator, value, true)),
};

/** By filter field; each compiler is handed its whole key, which its refusals name. */
export const securityListFields: Readonly<Record<string, DeviceListProjectionFilterField>> = Object.fromEntries(
  Object.entries(COMPILERS).map(([name, compile]) => {
    const key = `securityStatus.${name}`;
    return [key, { deviceReported: true, sharedRead: true, compile: (operator: string, value: unknown) => compile(key, operator, value) }];
  }),
);
