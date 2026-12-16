/**
 * The values of the `securityStatus` projection in SQL (feature #13852 W6b):
 * each expression is the SQL form of what the security endpoints compute in
 * `routes/security/helpers.ts` (`toStatusResponse`, `computePosture`,
 * `normalizeEncryption`, `deriveEncryptionMethod`, `parseEncryptionVolumes`,
 * `parsePasswordPolicySummary`, `parseLocalAdminSummary`) and in the
 * `/security/encryption` handler. The helpers stay the definition; the
 * projection's integration suite holds the two equal on a corpus of reports.
 *
 * The agent's JSON is read as the helpers read it: booleans and numbers as
 * values, numeric strings and words (`"yes"`, `"off"`), the first non-null of
 * a list of key aliases, and text trimmed as JavaScript trims it. Two known
 * gaps, in forms agents do not send: a numeric string in hexadecimal, octal or
 * binary (`"0x10"`), or longer than 400 characters, is a number in JavaScript
 * and no value here.
 *
 * Every expression is a pure function of one `security_status` row (`row`)
 * and, for the posture, the device's status. It takes the row's alias, so the
 * page's lateral, a sort's one pass over the matching devices and a filter's
 * condition all use the same definition.
 */
import { sql, type SQL } from 'drizzle-orm';
import { providerCatalog } from '../../../routes/security/schemas';
import { jsTrimSql } from '../../filterEngine';

const TRUE_WORDS = sql.raw("('true', '1', 'yes', 'on', 'enabled')");
const FALSE_WORDS = sql.raw("('false', '0', 'no', 'off', 'disabled')");
/** The largest finite double; anything above it is Infinity in JavaScript, which the helpers drop. */
const DOUBLE_MAX = sql.raw('1.7976931348623157e308::numeric');
const DOUBLE_TINY = sql.raw('5e-324::numeric');

/**
 * The most entries read of each JSON list of a report, the first ones in its
 * order: every value made from a list (a row's, a sort's, a filter's) reads the
 * same entries. A report's size is the device's choice; these are well above
 * what the agent sends. It reports one volume per drive, and no checks today
 * (the endpoints take them when a report has them). It lists every local or
 * administrator account, but also reports the counts itself, which count in
 * full, and the 64 KiB ingest takes of a summary holds about this many accounts
 * in the agent's form.
 */
export const VOLUMES_READ = 100;
export const CHECKS_READ = 100;
export const ACCOUNTS_READ = 1000;

/**
 * `list`, a jsonb array or NULL, cut to its first `n` entries. The path takes
 * them by position, so the rest are never visited. (A LIMIT over
 * `jsonb_array_elements` would not do: it builds every entry first.)
 */
const firstEntries = (list: SQL, n: number): SQL => sql`jsonb_path_query_array(${list}, ${sql.raw(`'$[0 to ${n - 1}]'`)})`;

/** `toBoolean`. */
const toBool = (j: SQL): SQL => sql`(CASE jsonb_typeof(${j})
    WHEN 'boolean' THEN (${j})::boolean
    WHEN 'number' THEN (${j})::numeric <> 0
    WHEN 'string' THEN (CASE WHEN lower(${jsTrimSql(sql`${j} #>> '{}'`)}) IN ${TRUE_WORDS} THEN true
                             WHEN lower(${jsTrimSql(sql`${j} #>> '{}'`)}) IN ${FALSE_WORDS} THEN false END)
  END)`;

/** A double as JavaScript prints it: digits up to 1e21, an exponent beyond that and below 1e-6. */
const doubleText = (n: SQL): SQL => sql`(SELECT CASE WHEN x.n <> 0 AND (abs(x.n) >= 1e21 OR abs(x.n) < 1e-6) THEN replace(x.n::text, 'e-0', 'e-')
    ELSE trim_scale(x.n::text::numeric)::text END FROM (SELECT ${n} AS n) x)`;

/** `toStringValue`: trimmed text, blank as no value; a number or boolean as its JavaScript text. */
const toText = (j: SQL): SQL => sql`(CASE jsonb_typeof(${j})
    WHEN 'string' THEN nullif(${jsTrimSql(sql`${j} #>> '{}'`)}, '')
    WHEN 'number' THEN ${doubleText(toDouble(sql`(${j})::numeric`))}
    WHEN 'boolean' THEN ${j} #>> '{}'
  END)`;

/** A numeric as the double JavaScript holds; out of range is no value, below the smallest is 0. */
const toDouble = (n: SQL): SQL => sql`(CASE WHEN abs(${n}) > ${DOUBLE_MAX} THEN NULL
    WHEN abs(${n}) < ${DOUBLE_TINY} THEN 0::float8 ELSE (${n})::float8 END)`;

/**
 * `toNumber`: a number, or a string `Number()` reads as a finite decimal (blank
 * is 0). The length and exponent bounds keep the cast inside `numeric`.
 */
const toNumber = (j: SQL): SQL => {
  const text = jsTrimSql(sql`${j} #>> '{}'`);
  return sql`(CASE jsonb_typeof(${j})
    WHEN 'number' THEN ${toDouble(sql`(${j})::numeric`)}
    WHEN 'string' THEN (CASE WHEN ${text} = '' THEN 0::float8
      WHEN length(${text}) <= 400 AND ${text} ~ '^[+-]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][+-]?[0-9]{1,4})?$' THEN ${toDouble(sql`(${text})::numeric`)} END)
  END)`;
};

/** `a ?? b ?? c` over JSON keys: the first one present and not JSON null. */
const firstOf = (object: SQL, keys: readonly string[]): SQL =>
  sql`coalesce(${sql.join(keys.map((key) => sql`nullif(${object} -> ${key}::text, 'null'::jsonb)`), sql`, `)})`;

/** `Math.round`. */
const round = (n: SQL): SQL => sql`floor(${n} + 0.5)`;
/** A rounded number as JavaScript prints it. */
const integerText = (n: SQL): SQL => doubleText(round(n));

export interface SecurityRow {
  provider: SQL;
  realTimeProtection: SQL;
  threatCount: SQL;
  firewallEnabled: SQL;
  encryptionStatus: SQL;
  encryptionDetails: SQL;
  localAdminSummary: SQL;
  passwordPolicySummary: SQL;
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
    localAdminSummary: column('local_admin_summary'),
    passwordPolicySummary: column('password_policy_summary'),
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export const PROVIDER_IDS: readonly string[] = Object.keys(providerCatalog);

/** `normalizeProvider`: a catalog id, else `other`. */
export const providerId = (row: SecurityRow): SQL =>
  sql`(CASE WHEN ${row.provider}::text IN (${sql.join(PROVIDER_IDS.map((id) => sql`${id}`), sql`, `)}) THEN ${row.provider}::text ELSE 'other' END)`;

const providerField = (row: SecurityRow, field: 'name' | 'vendor'): SQL => {
  const whens = Object.values(providerCatalog).filter((entry) => entry.id !== 'other')
    .map((entry) => sql`WHEN ${entry.id} THEN ${entry[field]}`);
  return sql`(CASE ${row.provider}::text ${sql.join(whens, sql` `)} ELSE ${providerCatalog.other[field]} END)`;
};
export const providerName = (row: SecurityRow): SQL => providerField(row, 'name');
export const providerVendor = (row: SecurityRow): SQL => providerField(row, 'vendor');

// ---------------------------------------------------------------------------
// Encryption
// ---------------------------------------------------------------------------

/** `normalizeEncryption`; a device with no report is `unencrypted`, as the endpoints treat `unknown`. */
export const encryptionState = (row: SecurityRow): SQL => {
  const text = sql`lower(coalesce(${row.encryptionStatus}, 'unknown'))`;
  return sql`(CASE WHEN ${text} LIKE '%partial%' THEN 'partial' WHEN ${text} LIKE '%unencrypted%' THEN 'unencrypted'
    WHEN ${text} LIKE '%encrypted%' THEN 'encrypted' ELSE 'unencrypted' END)`;
};

const volumesOf = (row: SecurityRow): SQL =>
  firstEntries(sql`(CASE WHEN jsonb_typeof(${row.encryptionDetails} -> 'volumes') = 'array' THEN ${row.encryptionDetails} -> 'volumes' END)`, VOLUMES_READ);
const sourceOf = (row: SecurityRow): SQL => sql`lower(${toText(sql`${row.encryptionDetails} -> 'source'`)})`;

/** `deriveEncryptionMethod`: the first protected volume's method for `lsblk`. `state` is the row's `encryptionState`. */
export const encryptionMethod = (row: SecurityRow, state: SQL = encryptionState(row)): SQL => {
  const method = sql`lower(${toText(sql`v.volume -> 'method'`)})`;
  return sql`(CASE WHEN ${state} = 'unencrypted' THEN 'none'
    WHEN ${sourceOf(row)} IN ('bitlocker', 'filevault') THEN ${sourceOf(row)}
    WHEN ${sourceOf(row)} = 'lsblk' THEN coalesce((
      SELECT ${method} FROM jsonb_array_elements(${volumesOf(row)}) WITH ORDINALITY v(volume, n)
       WHERE jsonb_typeof(v.volume) = 'object' AND ${toBool(sql`v.volume -> 'protected'`)} IS TRUE AND ${method} <> 'none'
       ORDER BY v.n LIMIT 1), 'unknown')
    ELSE 'unknown' END)`;
};

/** `bitLockerEnumName`: an integer code as its name (`unknownName` outside the table), any other text as is. */
const bitLockerName = (text: SQL, names: readonly string[], unknownName: string): SQL => {
  const digits = sql`ltrim(ltrim(${text}, '-'), '0')`;
  const whens = names.map((name, code) => sql`WHEN ${code === 0 ? '' : String(code)} THEN ${name}`);
  return sql`(CASE WHEN ${text} ~ '^-?[0-9]+$' THEN
      (CASE WHEN ${text} LIKE '-%' AND ${digits} <> '' THEN ${unknownName}
            ELSE (CASE ${digits} ${sql.join(whens, sql` `)} ELSE ${unknownName} END) END)
    ELSE ${text} END)`;
};
/** Codes of the BitLocker module enums, by position (`routes/security/helpers.ts`). */
const BITLOCKER_METHODS = ['none', 'aes128diffuser', 'aes256diffuser', 'aes128', 'aes256', 'hardware', 'xtsaes128', 'xtsaes256'];
const BITLOCKER_STATUSES = ['FullyDecrypted', 'FullyEncrypted', 'EncryptionInProgress', 'DecryptionInProgress',
  'EncryptionSuspended', 'DecryptionSuspended', 'FullyEncryptedWipeInProgress', 'FullyEncryptedWipeSuspended'];

/**
 * `parseEncryptionVolumes`, or the endpoint's one row for the system volume
 * when no volume is reported. `os` is the device's; `state` and `reported` are
 * the row's `encryptionState` and `encryptionMethod`.
 */
export const encryptionVolumes = (row: SecurityRow, os: SQL, state: SQL, reported: SQL): SQL => {
  const bitLocker = sql`${sourceOf(row)} = 'bitlocker'`;
  const method = toText(sql`v.volume -> 'method'`);
  const status = toText(sql`v.volume -> 'status'`);
  const fallbackMethod = sql`(CASE ${reported} WHEN 'bitlocker' THEN 'BitLocker' WHEN 'filevault' THEN 'FileVault'
      WHEN 'luks' THEN 'LUKS' WHEN 'none' THEN 'None' WHEN 'unknown' THEN 'Unknown' ELSE ${reported} END)`;
  return sql`coalesce((
    SELECT jsonb_agg(jsonb_build_object(
        'drive', coalesce(${toText(sql`v.volume -> 'mount'`)}, '-'),
        'encrypted', coalesce(${toBool(sql`v.volume -> 'protected'`)}, false),
        'method', coalesce(CASE WHEN ${bitLocker} THEN ${bitLockerName(method, BITLOCKER_METHODS, 'unknown')} ELSE ${method} END, 'unknown'),
        'status', CASE WHEN ${bitLocker} THEN ${bitLockerName(status, BITLOCKER_STATUSES, 'Unknown')} ELSE ${status} END,
        'percentEncrypted', ${toNumber(sql`v.volume -> 'percentEncrypted'`)}
      ) ORDER BY v.n)
      FROM jsonb_array_elements(${volumesOf(row)}) WITH ORDINALITY v(volume, n) WHERE jsonb_typeof(v.volume) = 'object'
  ), jsonb_build_array(jsonb_build_object(
    'drive', CASE ${os}::text WHEN 'windows' THEN 'C:' WHEN 'macos' THEN 'Macintosh HD' ELSE '/dev/sda1' END,
    'encrypted', ${state} <> 'unencrypted',
    'method', ${fallbackMethod},
    'status', NULL::text,
    'percentEncrypted', NULL::float8)))`;
};

// ---------------------------------------------------------------------------
// Password policy
// ---------------------------------------------------------------------------

const reportedChecks = (row: SecurityRow): SQL =>
  firstEntries(sql`(CASE WHEN jsonb_typeof(${row.passwordPolicySummary} -> 'checks') = 'array' THEN ${row.passwordPolicySummary} -> 'checks' END)`, CHECKS_READ);

/** The thresholds the endpoint checks when the report lists no checks of its own, in its order. */
export const THRESHOLD_CHECKS = [
  { rule: 'Minimum length (12+)', key: 'min_length', required: '12 chars' },
  { rule: 'Complexity required', key: 'complexity', required: 'Enabled' },
  { rule: 'Maximum age (90 days)', key: 'max_age', required: '90 days' },
  { rule: 'Account lockout (5 attempts)', key: 'lockout', required: '1-5 attempts' },
  { rule: 'Password history (5)', key: 'history', required: '5+' },
] as const;
type ThresholdKey = (typeof THRESHOLD_CHECKS)[number]['key'];

/** Each threshold's `pass` (NULL where its setting is unreadable) and `current` text. */
function thresholds(row: SecurityRow): Record<ThresholdKey, { pass: SQL; current: SQL }> {
  const summary = row.passwordPolicySummary;
  const number = (...keys: string[]) => toNumber(firstOf(summary, keys));
  const minLength = number('minLength', 'minimumLength', 'passwordMinLength');
  const complexity = toBool(firstOf(summary, ['complexityEnabled', 'complexity', 'passwordComplexity']));
  const maxAge = number('maxAgeDays', 'maxPasswordAgeDays', 'passwordMaxAgeDays');
  const lockout = number('lockoutThreshold', 'accountLockoutThreshold', 'maxFailedAttempts');
  const history = number('historyCount', 'passwordHistoryCount', 'passwordHistory');
  const current = (value: SQL, text: SQL) => sql`(CASE WHEN ${value} IS NULL THEN 'Unknown' ELSE ${text} END)`;
  return {
    min_length: { pass: sql`${minLength} >= 12`, current: current(minLength, sql`${integerText(minLength)} || ' chars'`) },
    complexity: { pass: complexity, current: current(complexity, sql`(CASE WHEN ${complexity} THEN 'Enabled' ELSE 'Disabled' END)`) },
    max_age: {
      pass: sql`(${maxAge} > 0 AND ${maxAge} <= 90)`,
      current: current(maxAge, sql`(CASE WHEN ${maxAge} <= 0 THEN 'Never expires' ELSE ${integerText(maxAge)} || ' days' END)`),
    },
    lockout: { pass: sql`(${lockout} > 0 AND ${lockout} <= 5)`, current: current(lockout, sql`${integerText(lockout)} || ' attempts'`) },
    history: { pass: sql`${history} >= 5`, current: current(history, integerText(history)) },
  };
}

/** `parsePasswordPolicySummary(...).compliant`. */
export const passwordCompliant = (row: SecurityRow): SQL => {
  const all = sql.join(Object.values(thresholds(row)).map(({ pass }) => sql`coalesce(${pass}, false)`), sql` AND `);
  return sql`(SELECT CASE WHEN count(*) > 0 THEN bool_and(coalesce(${toBool(sql`c.item -> 'pass'`)}, false)) ELSE (${all}) END
      FROM jsonb_array_elements(${reportedChecks(row)}) c(item) WHERE jsonb_typeof(c.item) = 'object')`;
};

/** `parsePasswordPolicySummary(...).checks`. */
export const passwordChecks = (row: SecurityRow): SQL => {
  const key = sql`coalesce(${toText(sql`c.item -> 'key'`)}, 'check_' || c.n)`;
  const optional = (name: string) => {
    const text = toText(sql`c.item -> ${name}::text`);
    return sql`(CASE WHEN ${text} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(${name}::text, ${text}) END)`;
  };
  const values = thresholds(row);
  const fallback = sql.join(THRESHOLD_CHECKS.map((t) => sql`jsonb_build_object('rule', ${t.rule}::text, 'key', ${t.key}::text,
      'pass', coalesce(${values[t.key].pass}, false), 'current', ${values[t.key].current}, 'required', ${t.required}::text)`), sql`, `);
  return sql`coalesce((
    SELECT jsonb_agg(jsonb_build_object('rule', coalesce(${toText(sql`c.item -> 'rule'`)}, ${key}), 'key', ${key},
        'pass', coalesce(${toBool(sql`c.item -> 'pass'`)}, false)) || ${optional('current')} || ${optional('required')} ORDER BY c.n)
      FROM jsonb_array_elements(${reportedChecks(row)}) WITH ORDINALITY c(item, n) WHERE jsonb_typeof(c.item) = 'object'
  ), jsonb_build_array(${fallback}))`;
};

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

const ACCOUNT_LISTS = ['accounts', 'adminAccounts', 'members', 'users'] as const;

/**
 * The largest of the accounts listed and the counts reported under `counts`
 * (`greatest` skips an unreadable one), over one walk of the list.
 */
const accountCount = (row: SecurityRow, counts: readonly (readonly string[])[]): SQL => {
  const summary = row.localAdminSummary;
  const list = sql`(CASE ${sql.join(ACCOUNT_LISTS.map((key) => sql`WHEN jsonb_typeof(${summary} -> ${key}::text) = 'array' THEN ${summary} -> ${key}::text`), sql` `)} END)`;
  const reported = sql.join(counts.map((keys) => round(toNumber(firstOf(summary, keys)))), sql`, `);
  return sql`(SELECT greatest(count(*)::float8, ${reported}) FROM jsonb_array_elements(${firstEntries(list, ACCOUNTS_READ)}) a(account) WHERE jsonb_typeof(a.account) = 'object')`;
};
const ADMIN_COUNT_KEYS = ['adminCount', 'totalAdmins', 'count'] as const;
const LOCAL_COUNT_KEYS = ['localAccountCount', 'localAccounts', 'accountCount'] as const;

/** `parseLocalAdminSummary(...).totalAdmins`. */
export const adminAccounts = (row: SecurityRow): SQL => accountCount(row, [ADMIN_COUNT_KEYS]);

/** `parseLocalAdminSummary(...).localAccounts`, never below the administrators. */
export const localAccounts = (row: SecurityRow): SQL => accountCount(row, [ADMIN_COUNT_KEYS, LOCAL_COUNT_KEYS]);

// ---------------------------------------------------------------------------
// Antivirus posture
// ---------------------------------------------------------------------------

/**
 * `computePosture` of a device that is online: `status` and `riskLevel` (an
 * offline device is `offline` and `medium`). `state` is the row's
 * `encryptionState`.
 */
export const onlinePosture = (row: SecurityRow, state: SQL = encryptionState(row)): { status: SQL; riskLevel: SQL } => {
  const threats = sql`coalesce(${row.threatCount}, 0)`;
  const score = sql`((CASE WHEN ${row.realTimeProtection} IS FALSE THEN 2 ELSE 0 END) + (CASE WHEN ${row.firewallEnabled} IS FALSE THEN 1 ELSE 0 END)
    + (CASE WHEN ${state} = 'unencrypted' THEN 1 ELSE 0 END) + least(3, ${threats}))`;
  const unverified = sql`(${row.realTimeProtection} IS NULL OR ${row.firewallEnabled} IS NULL)`;
  return {
    status: sql`(CASE WHEN ${score} = 0 THEN (CASE WHEN ${unverified} THEN 'at_risk' ELSE 'protected' END)
      WHEN ${score} >= 5 THEN 'unprotected' ELSE 'at_risk' END)`,
    riskLevel: sql`(CASE WHEN ${score} = 0 THEN 'low' WHEN ${score} >= 5 THEN (CASE WHEN ${threats} > 0 THEN 'critical' ELSE 'high' END)
      WHEN ${score} >= 3 THEN 'high' ELSE 'medium' END)`,
  };
};

export const OFFLINE_POSTURE = { status: 'offline', riskLevel: 'medium' } as const;
/** An online device that never reported: at risk for no encryption, no more. */
export const NEVER_REPORTED_POSTURE = { status: 'at_risk', riskLevel: 'medium' } as const;
