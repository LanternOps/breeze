/**
 * The password settings of an agent's report (`passwordPolicySummary`), and
 * what a setting missing from it means on each operating system.
 *
 * The agent leaves some settings out when they are zero or false. Such a gap is
 * a reading, and a failing one: `leftOut` holds the value it stands for. Any
 * other gap is `null`: nobody read the setting. The entries follow the agent's
 * collectors (`agent/internal/security/status.go`, `password_policy.go`); change
 * them together.
 *
 * It applies to a key that is absent from a summary that was sent. A report
 * without a summary (the agent sends none when its read failed), and a key sent
 * as `null` or as text that is no value, stay unread.
 *
 * Used by the security endpoints (`routes/security/helpers.ts`), the device
 * list's SQL (`securityStatusValues.ts`) and the posture evidence
 * (`securityPosture.ts`).
 */
export type PasswordPolicyOs = 'windows' | 'macos' | 'linux';
type LeftOut<T> = Readonly<Record<PasswordPolicyOs, { value: T | null; reason: string }>>;
interface Setting<T> {
  /** The names the setting is read under, the first one present and not null. */
  keys: readonly string[];
  leftOut: LeftOut<T>;
}

const WINDOWS = 'Zero and false are sent. A key is left out only when its value could not be parsed or its source has no such field.';
const MACOS = 'Sent whenever `pwpolicy` prints it, zero and false included; left out only when it is not in the output.';

export const PASSWORD_POLICY_SETTINGS = {
  minLength: {
    keys: ['minLength', 'minimumLength', 'passwordMinLength'],
    leftOut: {
      windows: { value: null, reason: WINDOWS },
      macos: { value: null, reason: MACOS },
      linux: { value: null, reason: '`login.defs` was unreadable or has no PASS_MIN_LEN; the PAM module may set a length the agent does not read.' },
    },
  },
  complexity: {
    keys: ['complexityEnabled', 'complexity', 'passwordComplexity'],
    leftOut: {
      windows: { value: null, reason: `${WINDOWS} NetUserModalsGet has no complexity.` },
      macos: { value: null, reason: MACOS },
      linux: { value: false, reason: 'Only ever sent as true, when a PAM file names pam_pwquality or pam_cracklib. Left out: none does.' },
    },
  },
  maxAge: {
    keys: ['maxAgeDays', 'maxPasswordAgeDays', 'passwordMaxAgeDays'],
    leftOut: {
      windows: { value: null, reason: `${WINDOWS} "Never expires" is sent as 0.` },
      macos: { value: 0, reason: 'Sent only when above zero. Left out: passwords never expire.' },
      linux: { value: null, reason: '`login.defs` was unreadable or has no PASS_MAX_DAYS; any number in it is sent, 99999 too.' },
    },
  },
  lockout: {
    keys: ['lockoutThreshold', 'accountLockoutThreshold', 'maxFailedAttempts'],
    leftOut: {
      windows: { value: null, reason: `${WINDOWS} NetUserModalsGet reads the lockout apart, and that read can fail.` },
      macos: { value: null, reason: MACOS },
      linux: { value: null, reason: '`faillock.conf` sets no `deny`: the module default applies, and the agent does not read whether the module is on.' },
    },
  },
  history: {
    keys: ['historyCount', 'passwordHistoryCount', 'passwordHistory'],
    leftOut: {
      windows: { value: null, reason: WINDOWS },
      macos: { value: null, reason: MACOS },
      linux: { value: null, reason: 'Never read on Linux.' },
    },
  },
} as const satisfies Record<string, Setting<number> | Setting<boolean>>;

export type PasswordPolicySetting = keyof typeof PASSWORD_POLICY_SETTINGS;

/**
 * The setting as the report carries it: the first key present and not null, the
 * value its absence stands for on `os`, or null when nobody read it.
 */
export function rawPasswordSetting(summary: unknown, setting: PasswordPolicySetting, os: PasswordPolicyOs): unknown {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const { keys, leftOut } = PASSWORD_POLICY_SETTINGS[setting];
  const report = summary as Record<string, unknown>;
  const sent = keys.filter((key) => Object.hasOwn(report, key));
  if (sent.length === 0) return leftOut[os].value;
  return sent.map((key) => report[key]).find((value) => value !== null && value !== undefined) ?? null;
}

/** How many settings `os` left out of `summary` because they are zero or false: each one is a failed check. */
export function failingSettingsLeftOut(summary: unknown, os: PasswordPolicyOs): number {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return 0;
  return Object.values(PASSWORD_POLICY_SETTINGS)
    .filter(({ keys, leftOut }) => leftOut[os].value !== null && !keys.some((key) => Object.hasOwn(summary, key))).length;
}
