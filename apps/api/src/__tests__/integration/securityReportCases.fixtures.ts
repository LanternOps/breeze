/**
 * What an agent's report says about a device's encryption and password policy,
 * and what the security pages must read from it. One table for both versions
 * of the rule: `routes/security/helpers.unmeasured.test.ts` runs it against the
 * helpers, `securityUnmeasuredValues.integration.test.ts` against the SQL of
 * the device list, on real Postgres.
 */
type Os = 'windows' | 'macos' | 'linux';
type Result = 'pass' | 'fail' | 'unknown';

export interface EncryptionCase {
  name: string;
  os: Os;
  encryptionStatus: string | null;
  encryptionDetails: unknown;
  state: 'encrypted' | 'partial' | 'unencrypted' | 'unknown';
  method: string;
}

const bitLocker = (...volumes: unknown[]) => ({ source: 'bitlocker', volumes });
const C = (value: unknown) => ({ mount: 'C:', method: 'xtsaes128', status: 'FullyDecrypted', protected: value });
const D = (value: unknown) => ({ mount: 'D:', method: 'xtsaes128', status: 'FullyEncrypted', protected: value });

export const ENCRYPTION_CASES: readonly EncryptionCase[] = [
  { name: 'enc-unprotected', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(C(false)), state: 'unencrypted', method: 'none' },
  { name: 'enc-two-unprotected', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(C(false), D(false)), state: 'unencrypted', method: 'none' },
  { name: 'enc-blank-state', os: 'windows', encryptionStatus: ' ', encryptionDetails: bitLocker(C(false)), state: 'unencrypted', method: 'none' },
  { name: 'enc-null-state', os: 'windows', encryptionStatus: null, encryptionDetails: { ...bitLocker(C('off')), source: 'BitLocker' }, state: 'unencrypted', method: 'none' },
  { name: 'enc-some', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(C(true), D(false)), state: 'partial', method: 'bitlocker' },
  { name: 'enc-all', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(C(true), D(true)), state: 'encrypted', method: 'bitlocker' },
  // One volume read as unprotected is a measured gap, whatever else is missing; a protected one alone decides nothing.
  { name: 'enc-false-and-unread', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(C(false), { mount: 'D:' }), state: 'unencrypted', method: 'none' },
  { name: 'enc-true-and-unread', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(C(true), { mount: 'D:' }), state: 'unknown', method: 'unknown' },
  { name: 'enc-unread-volume', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker({ mount: 'C:' }), state: 'unknown', method: 'unknown' },
  { name: 'enc-no-volumes', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker(), state: 'unknown', method: 'unknown' },
  { name: 'enc-not-volumes', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: bitLocker('C:', null, 3), state: 'unknown', method: 'unknown' },
  { name: 'enc-no-details', os: 'windows', encryptionStatus: 'unknown', encryptionDetails: null, state: 'unknown', method: 'unknown' },
  // A state the agent did read stands, whatever the volumes say.
  { name: 'enc-read-state', os: 'windows', encryptionStatus: 'encrypted', encryptionDetails: bitLocker(C(true), D(false)), state: 'encrypted', method: 'bitlocker' },
  // macOS says `false` for any answer that is not "FileVault is On", an unreadable one too.
  { name: 'enc-macos', os: 'macos', encryptionStatus: 'unknown', encryptionDetails: { source: 'filevault', volumes: [{ mount: '/', method: 'filevault', protected: false }] }, state: 'unknown', method: 'unknown' },
  { name: 'enc-linux', os: 'linux', encryptionStatus: 'unknown', encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/home', method: 'none', protected: false }] }, state: 'unknown', method: 'unknown' },
];

export interface PasswordCase {
  name: string;
  os: Os;
  summary: unknown;
  /** min_length, complexity, max_age, lockout, history. */
  results: readonly [Result, Result, Result, Result, Result];
  compliance: 'compliant' | 'non_compliant' | 'unknown';
}

const ALL = { minLength: 14, complexityEnabled: true, maxAgeDays: 60, lockoutThreshold: 5, historyCount: 10 };
const without = (...keys: Array<keyof typeof ALL>) => Object.fromEntries(Object.entries(ALL).filter(([key]) => !keys.includes(key as keyof typeof ALL)));
const NOTHING = ['unknown', 'unknown', 'unknown', 'unknown', 'unknown'] as const;

export const PASSWORD_CASES: readonly PasswordCase[] = [
  ...(['windows', 'macos', 'linux'] as const).flatMap((os): PasswordCase[] => [
    { name: `pw-all-${os}`, os, summary: ALL, results: ['pass', 'pass', 'pass', 'pass', 'pass'], compliance: 'compliant' },
    { name: `pw-absent-${os}`, os, summary: null, results: NOTHING, compliance: 'unknown' },
    { name: `pw-array-${os}`, os, summary: [], results: NOTHING, compliance: 'unknown' },
  ]),
  // Windows writes 0 and false; a key it leaves out was not read (`netapi` has no complexity).
  { name: 'pw-windows-netapi', os: 'windows', summary: { source: 'netapi', ...without('complexityEnabled') }, results: ['pass', 'unknown', 'pass', 'pass', 'pass'], compliance: 'unknown' },
  { name: 'pw-windows-no-age', os: 'windows', summary: { source: 'secedit', ...without('maxAgeDays') }, results: ['pass', 'pass', 'unknown', 'pass', 'pass'], compliance: 'unknown' },
  // macOS leaves the age out when passwords never expire.
  { name: 'pw-macos-no-age', os: 'macos', summary: { source: 'pwpolicy', ...without('maxAgeDays') }, results: ['pass', 'pass', 'fail', 'pass', 'pass'], compliance: 'non_compliant' },
  { name: 'pw-macos-no-complexity', os: 'macos', summary: { source: 'pwpolicy', ...without('complexityEnabled') }, results: ['pass', 'unknown', 'pass', 'pass', 'pass'], compliance: 'unknown' },
  { name: 'pw-macos-only-source', os: 'macos', summary: { source: 'pwpolicy' }, results: ['unknown', 'unknown', 'fail', 'unknown', 'unknown'], compliance: 'non_compliant' },
  { name: 'pw-macos-alias', os: 'macos', summary: { ...without('maxAgeDays'), maxPasswordAgeDays: 30 }, results: ['pass', 'pass', 'pass', 'pass', 'pass'], compliance: 'compliant' },
  // Sent but unreadable, or sent as null: the agent says it has no reading.
  { name: 'pw-macos-null-age', os: 'macos', summary: { ...ALL, maxAgeDays: null }, results: ['pass', 'pass', 'unknown', 'pass', 'pass'], compliance: 'unknown' },
  { name: 'pw-macos-text-age', os: 'macos', summary: { ...ALL, maxAgeDays: 'often' }, results: ['pass', 'pass', 'unknown', 'pass', 'pass'], compliance: 'unknown' },
  // Linux only ever sends complexity as true, and never reads the history.
  { name: 'pw-linux-no-pwquality', os: 'linux', summary: { source: 'login.defs', ...without('complexityEnabled', 'historyCount') }, results: ['pass', 'fail', 'pass', 'pass', 'unknown'], compliance: 'non_compliant' },
  { name: 'pw-linux-no-age', os: 'linux', summary: { source: 'login.defs', ...without('maxAgeDays') }, results: ['pass', 'pass', 'unknown', 'pass', 'pass'], compliance: 'unknown' },
  { name: 'pw-linux-no-lockout', os: 'linux', summary: { source: 'login.defs', ...without('lockoutThreshold') }, results: ['pass', 'pass', 'pass', 'unknown', 'pass'], compliance: 'unknown' },
  { name: 'pw-linux-null-complexity', os: 'linux', summary: { ...ALL, complexityEnabled: null }, results: ['pass', 'unknown', 'pass', 'pass', 'pass'], compliance: 'unknown' },
];
