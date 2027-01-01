/**
 * What the server asks of a password: `isPasswordStrong` in
 * `apps/api/src/services/password.ts`. The one list for every form that sets a
 * password; `passwordRule.test.ts` compares it with the server's.
 */
export const PASSWORD_RULES = [
  { key: 'length', test: (password: string) => password.length >= 8 && password.length <= 128 },
  { key: 'lowercase', test: (password: string) => /[a-z]/.test(password) },
  { key: 'uppercase', test: (password: string) => /[A-Z]/.test(password) },
  { key: 'number', test: (password: string) => /[0-9]/.test(password) },
] as const;

/** Whether the server takes this password. */
export const meetsPasswordRule = (password: string): boolean => PASSWORD_RULES.every((rule) => rule.test(password));
