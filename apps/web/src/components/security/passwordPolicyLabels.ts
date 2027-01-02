import type { TFunction } from 'i18next';

type T = TFunction<'security'>;

// The texts the API writes for the checks it makes itself (THRESHOLD_CHECKS in
// securityStatusValues.ts). A check the device lists on its own stays as sent.
const RULES: Record<string, string> = {
  'Minimum length (12+)': 'ruleMinLength',
  'Complexity required': 'ruleComplexity',
  'Maximum age (90 days)': 'ruleMaxAge',
  'Account lockout (5 attempts)': 'ruleLockout',
  'Password history (5)': 'ruleHistory',
};
const VALUES: Record<string, string> = {
  Enabled: 'valueEnabled',
  Disabled: 'valueDisabled',
  Unknown: 'unknown',
  'Never expires': 'valueNeverExpires',
  '1-5 attempts': 'valueOneToFiveAttempts',
};
const UNITS: Record<string, string> = { chars: 'valueChars', days: 'valueDays', attempts: 'valueAttempts' };

export function passwordRuleLabel(rule: string, t: T): string {
  const key = RULES[rule];
  return key ? t(/* i18n-dynamic */ `security:securityPasswordPolicyPage.${key}`) : rule;
}

/** A check's current or required value in words; null stays null. */
export function passwordValueLabel(value: string | null | undefined, t: T): string | null {
  if (value === null || value === undefined) return null;
  const key = VALUES[value];
  if (key) return t(/* i18n-dynamic */ `security:securityPasswordPolicyPage.${key}`);
  const [, count, unit] = /^(\d+) (chars|days|attempts)$/.exec(value) ?? [];
  return unit ? t(/* i18n-dynamic */ `security:securityPasswordPolicyPage.${UNITS[unit]}`, { count: Number(count) }) : value;
}
