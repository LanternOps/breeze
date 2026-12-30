/**
 * The values of the `securityStatus` projection in SQL (feature #13852 W6b):
 * each expression is the SQL form of what the security endpoints compute in
 * `routes/security/helpers.ts` (`toStatusResponse`, `computePosture`,
 * `readEncryptionState`, `deriveEncryptionMethod`, `parseEncryptionVolumes`,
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
 *
 * A value made from the report's JSON takes a `SecurityReport` instead: a row of
 * `reportRead`, which reads each JSON column from storage once. No other
 * expression names such a column itself, but one: `encryptionStateOfRow`, the
 * state for a sort or a filter, opens the encryption details of the rows whose
 * state word is unread, and of no other.
 */
import { sql, type SQL } from 'drizzle-orm';
import { providerCatalog } from '../../../routes/security/schemas';
import { jsTrimSql } from '../../filterSqlBase';
import { PASSWORD_POLICY_SETTINGS, type PasswordPolicySetting } from '../../passwordPolicySettings';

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

// ---------------------------------------------------------------------------
// The report's JSON, read once
// ---------------------------------------------------------------------------

const ACCOUNT_LISTS = ['accounts', 'adminAccounts', 'members', 'users'] as const;
/**
 * The encryption details, read apart by whether the row's state word is unread:
 * one of the two is always NULL. The state needs the details of an unread row
 * only (`unreadEncryption`); what needs those of every row takes both.
 */
const unreadEncryption = sql.raw('doc.json_encryption_unread');
const encryption = sql.raw('coalesce(doc.json_encryption_unread, doc.json_encryption_read)');
const passwords = sql.raw('doc.json_passwords');
const accounts = sql.raw('doc.json_accounts');
/** `rawPasswordSetting`: a setting as jsonb, the value its absence stands for on the device's system, or NULL. */
const passwordSetting = (name: PasswordPolicySetting): SQL => {
  const { keys, leftOut } = PASSWORD_POLICY_SETTINGS[name];
  const whens = Object.entries(leftOut).filter(([, { value }]) => value !== null)
    .map(([os, { value }]) => sql`WHEN ${os} THEN ${JSON.stringify(value)}::jsonb`);
  const sent = firstOf(passwords, keys);
  if (whens.length === 0) return sent;
  const absent = sql.join(keys.map((key) => sql`${passwords} -> ${key}::text IS NULL`), sql` AND `);
  return sql`(CASE WHEN jsonb_typeof(${passwords}) = 'object' AND ${absent} THEN (CASE doc.json_device_os ${sql.join(whens, sql` `)} END) ELSE ${sent} END)`;
};
const accountNumber = (...keys: string[]) => round(toNumber(firstOf(accounts, keys)));
const listAt = (object: SQL, key: string): SQL => sql`(CASE WHEN jsonb_typeof(${object} -> ${key}::text) = 'array' THEN ${object} -> ${key}::text END)`;

/** `encryptionDetails.source`, in lower case. */
const sourceOf = (details: SQL): SQL => sql`lower(${toText(sql`${details} -> 'source'`)})`;
/** The first `VOLUMES_READ` volumes, NULL where none are listed. */
const volumesOf = (details: SQL): SQL => firstEntries(listAt(details, 'volumes'), VOLUMES_READ);

/** What BitLocker volumes tell where the state word is unread (`readEncryptionState`), or NULL when they do not decide it. */
const bitLockerState = (source: SQL, volumes: SQL): SQL => sql`(CASE WHEN ${source} = 'bitlocker' THEN (
      SELECT CASE WHEN bool_or(p.protected IS FALSE) THEN (CASE WHEN bool_or(p.protected IS TRUE) THEN 'partial' ELSE 'unencrypted' END)
                  WHEN bool_and(p.protected IS TRUE) THEN 'encrypted' END
        FROM (SELECT ${toBool(sql`v.volume -> 'protected'`)} AS protected FROM jsonb_array_elements(${volumes}) v(volume)
               WHERE jsonb_typeof(v.volume) = 'object' OFFSET 0) p) END)`;

/** What the values are made from, by its column in `reportRead`. */
const REPORT_COLUMNS = {
  source: ['json_source', () => sourceOf(encryption)],
  volumes: ['json_volumes', () => volumesOf(encryption)],
  /** The state the volumes of a row with an unread state word tell; NULL where they do not decide it and where the word was read. */
  volumesState: ['json_volumes_state', () => bitLockerState(sourceOf(unreadEncryption), volumesOf(unreadEncryption))],
  /** The first `CHECKS_READ` checks of the password policy, NULL where none are listed. */
  checks: ['json_checks', () => firstEntries(listAt(passwords, 'checks'), CHECKS_READ)],
  minLength: ['json_min_length', () => toNumber(passwordSetting('minLength'))],
  complexity: ['json_complexity', () => toBool(passwordSetting('complexity'))],
  maxAge: ['json_max_age', () => toNumber(passwordSetting('maxAge'))],
  lockout: ['json_lockout', () => toNumber(passwordSetting('lockout'))],
  history: ['json_history', () => toNumber(passwordSetting('history'))],
  /** How many accounts the first list present holds, over its first `ACCOUNTS_READ` entries. */
  listedAccounts: ['json_listed_accounts', () => sql`(SELECT count(*)::float8
      FROM jsonb_array_elements(${firstEntries(sql`coalesce(${sql.join(ACCOUNT_LISTS.map((key) => listAt(accounts, key)), sql`, `)})`, ACCOUNTS_READ)}) a(account)
     WHERE jsonb_typeof(a.account) = 'object')`],
  /** Whether the report carries a local-administrator summary: a JSON object, as `toObject` reads it. */
  accountSummary: ['json_account_summary', () => sql`(jsonb_typeof(${accounts}) = 'object')`],
  adminCount: ['json_admin_count', () => accountNumber('adminCount', 'totalAdmins', 'count')],
  localAccountCount: ['json_local_account_count', () => accountNumber('localAccountCount', 'localAccounts', 'accountCount')],
} as const satisfies Record<string, readonly [string, () => SQL]>;

/** A row of `reportRead`: the plain columns it was given, and what the values read of the report's JSON. */
export type SecurityReport = SecurityRow & Readonly<Record<keyof typeof REPORT_COLUMNS, SQL>>;

/** A row of `reportRead` under `alias` (a code constant). */
export function securityReport(alias: string): SecurityReport {
  const json = Object.fromEntries(Object.entries(REPORT_COLUMNS).map(([name, [column]]) => [name, sql.raw(`${alias}.${column}`)]));
  return { ...securityRow(alias), ...(json as Record<keyof typeof REPORT_COLUMNS, SQL>) };
}

/**
 * The rows of `from`, where `row` is the alias of a `security_status` row, as a
 * subquery under `alias`: `columns` of it (those the caller's values use,
 * `encryption_status` for an encryption value) and `REPORT_COLUMNS`. `os` is the
 * device's operating system, which the password settings need.
 *
 * A jsonb column is read from storage and decompressed again by every
 * expression that names it, so one that a volume, a check or an account
 * evaluates would read the report for each of them. Here the inner SELECT names
 * each JSON column once: `||` with an empty object yields the value in memory,
 * and everything else is made from that. The encryption details are named
 * twice, in two CASEs that never both hold, so they too are read at most once. (It turns a value that is not an object
 * into an array, which has no keys either.) `OFFSET 0` keeps both levels: the
 * planner neither puts an expression back where its column is used nor computes
 * one that is not used, so a column no value needs is not read at all.
 *
 * A report's size needs no limit of its own: ingest takes at most 65,536
 * characters of JSON per column.
 */
export function reportRead(alias: string, row: string, os: SQL, columns: SQL, from: SQL): SQL {
  const json = (column: string) => sql.raw(`${row}.${column} || '{}'::jsonb`);
  const word = encryptionWord(securityRow(row));
  const values = Object.values(REPORT_COLUMNS).map(([column, value]) => sql`${value()} AS ${sql.raw(column)}`);
  return sql`(SELECT doc.*, ${sql.join(values, sql`, `)}
      FROM (SELECT ${columns}, ${os}::text AS json_device_os,
                   (CASE WHEN ${word} = 'unknown' THEN ${json('encryption_details')} END) AS json_encryption_unread,
                   (CASE WHEN ${word} <> 'unknown' THEN ${json('encryption_details')} END) AS json_encryption_read,
                   ${json('password_policy_summary')} AS json_passwords,
                   ${json('local_admin_summary')} AS json_accounts
              ${from} OFFSET 0) doc
    OFFSET 0) ${sql.raw(alias)}`;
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

/** `normalizeEncryption`: the state word alone. Blank or `unknown` is `unknown`; any other unrecognised word is `unencrypted`. */
export const encryptionWord = (row: SecurityRow): SQL => {
  const text = sql`lower(${jsTrimSql(sql`coalesce(${row.encryptionStatus}, 'unknown')`)})`;
  return sql`(CASE WHEN ${text} IN ('', 'unknown') THEN 'unknown' WHEN ${text} LIKE '%partial%' THEN 'partial' WHEN ${text} LIKE '%unencrypted%' THEN 'unencrypted'
    WHEN ${text} LIKE '%encrypted%' THEN 'encrypted' ELSE 'unencrypted' END)`;
};

/**
 * `readEncryptionState` of a row of `reportRead`. `word` is the row's
 * `encryptionWord`. Alone, it reads the details of a row whose word is unread
 * and of no other.
 */
export const encryptionState = (report: SecurityReport, word: SQL = encryptionWord(report)): SQL =>
  sql`(CASE WHEN ${word} = 'unknown' THEN coalesce(${report.volumesState}, 'unknown') ELSE ${word} END)`;

/** `deriveEncryptionMethod`: the first protected volume's method for `lsblk`. `state` is the row's `encryptionState`. */
export const encryptionMethod = (report: SecurityReport, state: SQL = encryptionState(report)): SQL => {
  const method = sql`lower(${toText(sql`v.volume -> 'method'`)})`;
  return sql`(CASE WHEN ${state} = 'unencrypted' THEN 'none' WHEN ${state} = 'unknown' THEN 'unknown'
    WHEN ${report.source} IN ('bitlocker', 'filevault') THEN ${report.source}
    WHEN ${report.source} = 'lsblk' THEN coalesce((
      SELECT ${method} FROM jsonb_array_elements(${report.volumes}) WITH ORDINALITY v(volume, n)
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
export const encryptionVolumes = (report: SecurityReport, os: SQL, state: SQL, reported: SQL): SQL => {
  const bitLocker = sql`${report.source} = 'bitlocker'`;
  const method = toText(sql`v.volume -> 'method'`);
  const status = toText(sql`v.volume -> 'status'`);
  const fallbackMethod = sql`(CASE ${reported} WHEN 'bitlocker' THEN 'BitLocker' WHEN 'filevault' THEN 'FileVault'
      WHEN 'luks' THEN 'LUKS' WHEN 'none' THEN 'None' WHEN 'unknown' THEN 'Unknown' ELSE ${reported} END)`;
  return sql`coalesce((
    SELECT jsonb_agg(jsonb_build_object(
        'drive', coalesce(${toText(sql`v.volume -> 'mount'`)}, '-'),
        'encrypted', ${toBool(sql`v.volume -> 'protected'`)},
        'method', coalesce(CASE WHEN ${bitLocker} THEN ${bitLockerName(method, BITLOCKER_METHODS, 'unknown')} ELSE ${method} END, 'unknown'),
        'status', CASE WHEN ${bitLocker} THEN ${bitLockerName(status, BITLOCKER_STATUSES, 'Unknown')} ELSE ${status} END,
        'percentEncrypted', ${toNumber(sql`v.volume -> 'percentEncrypted'`)}
      ) ORDER BY v.n)
      FROM jsonb_array_elements(${report.volumes}) WITH ORDINALITY v(volume, n) WHERE jsonb_typeof(v.volume) = 'object'
  ), jsonb_build_array(jsonb_build_object(
    'drive', CASE ${os}::text WHEN 'windows' THEN 'C:' WHEN 'macos' THEN 'Macintosh HD' ELSE '/dev/sda1' END,
    'encrypted', (CASE WHEN ${state} <> 'unknown' THEN ${state} <> 'unencrypted' END),
    'method', ${fallbackMethod},
    'status', NULL::text,
    'percentEncrypted', NULL::float8)))`;
};

// ---------------------------------------------------------------------------
// Password policy
// ---------------------------------------------------------------------------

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
function thresholds({ minLength, complexity, maxAge, lockout, history }: SecurityReport): Record<ThresholdKey, { pass: SQL; current: SQL }> {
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

/**
 * `parsePasswordPolicySummary(...).compliance` as a boolean: false when a check
 * failed, true when every check passed, NULL (unknown) when none failed but one
 * was not read. The thresholds' AND gives exactly that in SQL's own logic.
 */
export const passwordCompliant = (report: SecurityReport): SQL => {
  const all = sql.join(Object.values(thresholds(report)).map(({ pass }) => pass), sql` AND `);
  return sql`(SELECT CASE WHEN count(*) = 0 THEN (${all}) WHEN bool_or(c.pass IS FALSE) THEN false WHEN bool_and(c.pass IS TRUE) THEN true END
      FROM (SELECT ${toBool(sql`i.item -> 'pass'`)} AS pass FROM jsonb_array_elements(${report.checks}) i(item)
             WHERE jsonb_typeof(i.item) = 'object' OFFSET 0) c)`;
};

/** `policyCheck`'s two fields for a reading: `pass`, and the `result` that tells a failure from no reading. */
const checkResult = (reading: SQL): SQL =>
  sql`'pass', coalesce(${reading}, false), 'result', (CASE WHEN ${reading} THEN 'pass' WHEN NOT ${reading} THEN 'fail' ELSE 'unknown' END)`;

/** `parsePasswordPolicySummary(...).checks`. */
export const passwordChecks = (report: SecurityReport): SQL => {
  const key = sql`coalesce(${toText(sql`c.item -> 'key'`)}, 'check_' || c.n)`;
  const optional = (name: string) => {
    const text = toText(sql`c.item -> ${name}::text`);
    return sql`(CASE WHEN ${text} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(${name}::text, ${text}) END)`;
  };
  const values = thresholds(report);
  const fallback = sql.join(THRESHOLD_CHECKS.map((t) => sql`jsonb_build_object('rule', ${t.rule}::text, 'key', ${t.key}::text,
      ${checkResult(values[t.key].pass)}, 'current', ${values[t.key].current}, 'required', ${t.required}::text)`), sql`, `);
  return sql`coalesce((
    SELECT jsonb_agg(jsonb_build_object('rule', coalesce(${toText(sql`c.item -> 'rule'`)}, ${key}), 'key', ${key},
        ${checkResult(toBool(sql`c.item -> 'pass'`))}) || ${optional('current')} || ${optional('required')} ORDER BY c.n)
      FROM jsonb_array_elements(${report.checks}) WITH ORDINALITY c(item, n) WHERE jsonb_typeof(c.item) = 'object'
  ), jsonb_build_array(${fallback}))`;
};

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * A count made from the local-administrator summary, or NULL when the report
 * carries none (#14388). `parseLocalAdminSummary` reads a missing summary as 0
 * accounts; the list shows no count instead, so 0 means the device said 0.
 */
const ifAccountSummary = (report: SecurityReport, count: SQL): SQL => sql`(CASE WHEN ${report.accountSummary} THEN ${count} END)`;

/** `parseLocalAdminSummary(...).totalAdmins`: the larger of the accounts listed and the count reported (`greatest` skips an unreadable one). */
export const adminAccounts = (report: SecurityReport): SQL => ifAccountSummary(report, sql`greatest(${report.listedAccounts}, ${report.adminCount})`);

/** `parseLocalAdminSummary(...).localAccounts`, never below the administrators. */
export const localAccounts = (report: SecurityReport): SQL =>
  ifAccountSummary(report, sql`greatest(${report.listedAccounts}, ${report.adminCount}, ${report.localAccountCount})`);

// ---------------------------------------------------------------------------
// Antivirus posture
// ---------------------------------------------------------------------------

/**
 * `computePosture` of a device that is online: `status` and `riskLevel` (an
 * offline device is `offline` and `medium`). `word` is the row's
 * `encryptionWord`: the posture does not read the volumes.
 */
export const onlinePosture = (row: SecurityRow, word: SQL = encryptionWord(row)): { status: SQL; riskLevel: SQL } => {
  const threats = sql`coalesce(${row.threatCount}, 0)`;
  const score = sql`((CASE WHEN ${row.realTimeProtection} IS FALSE THEN 2 ELSE 0 END) + (CASE WHEN ${row.firewallEnabled} IS FALSE THEN 1 ELSE 0 END)
    + (CASE WHEN ${word} IN ('unencrypted', 'unknown') THEN 1 ELSE 0 END) + least(3, ${threats}))`;
  const unverified = sql`(${row.realTimeProtection} IS NULL OR ${row.firewallEnabled} IS NULL)`;
  return {
    status: sql`(CASE WHEN ${score} = 0 THEN (CASE WHEN ${unverified} THEN 'at_risk' ELSE 'protected' END)
      WHEN ${score} >= 5 THEN 'unprotected' ELSE 'at_risk' END)`,
    riskLevel: sql`(CASE WHEN ${score} = 0 THEN 'low' WHEN ${score} >= 5 THEN (CASE WHEN ${threats} > 0 THEN 'critical' ELSE 'high' END)
      WHEN ${score} >= 3 THEN 'high' ELSE 'medium' END)`,
  };
};

/**
 * `computeAntivirusStatus` (#14548): `protected`, `unprotected` or `unknown`
 * from real-time protection and the threat count alone. It does not read the
 * device's state, firewall or encryption, so it holds while a device is offline.
 */
export const antivirusStatus = (row: SecurityRow): SQL =>
  sql`(CASE WHEN ${row.realTimeProtection} IS FALSE OR coalesce(${row.threatCount}, 0) > 0 THEN 'unprotected'
    WHEN ${row.realTimeProtection} IS TRUE THEN 'protected' ELSE 'unknown' END)`;

export const OFFLINE_POSTURE = { status: 'offline', riskLevel: 'medium' } as const;
